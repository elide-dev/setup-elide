import { HttpClient } from '@actions/http-client'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const block = 16 * 1024 * 1024
const concurrency = 4

// Follow the GitHub redirect once. Reuse its short-lived asset URL for the
// whole transfer, without routing each range through github.com.
async function openAsset(http: HttpClient, url: string, ranged: boolean) {
  const headers = ranged ? { range: `bytes=0-${block - 1}` } : {}
  let { message } = await http.get(url, headers)
  if (ranged && message.statusCode === 302) {
    message.destroy()
    const target = message.headers.location
    if (!target?.startsWith('https://release-assets.githubusercontent.com/'))
      throw new Error('Unexpected release asset redirect')
    url = target
    message = (await http.get(url, headers)).message
  }
  return { message, url }
}

async function readRange(
  message: IncomingMessage,
  start: number,
  size: number
) {
  const end = Math.min(start + block, size)
  if (
    message.statusCode !== 206 ||
    message.headers['content-range'] !== `bytes ${start}-${end - 1}/${size}`
  ) {
    message.destroy()
    throw new Error('Unexpected release download range')
  }
  const data = Buffer.allocUnsafe(end - start)
  let offset = 0
  for await (const chunk of message) {
    if (offset + chunk.length > data.length)
      throw new Error('Oversized release download range')
    offset += chunk.copy(data, offset)
  }
  if (offset !== data.length)
    throw new Error('Incomplete release download range')
  return data
}

// Keep a bounded window in flight. Deliver bytes in file order to a single writer even when a later request finishes first.
async function* ranges(
  http: HttpClient,
  url: string,
  first: IncomingMessage,
  size: number
) {
  const read = async (start: number) => {
    const end = Math.min(start + block, size) - 1
    const message =
      start === 0
        ? first
        : (await http.get(url, { range: `bytes=${start}-${end}` })).message
    return readRange(message, start, size)
  }
  const pending: Promise<Buffer | Error>[] = []
  let next = 0
  try {
    while (next < size || pending.length) {
      while (next < size && pending.length < concurrency) {
        pending.push(
          read(next).catch(() => new Error('Release range download failed'))
        )
        next += block
      }
      const bytes = await pending.shift()!
      if (bytes instanceof Error) throw bytes
      yield bytes
    }
  } finally {
    http.dispose()
    await Promise.allSettled(pending)
  }
}

export async function downloadAsset(
  url: string,
  file: string,
  size: number | undefined,
  verifyWith: 'action' | 'rhun'
) {
  size ??= 0
  const ranged = Number.isSafeInteger(size) && size >= block * concurrency
  const http = new HttpClient('setup-elide', [], {
    allowRedirects: !ranged,
    keepAlive: ranged
  })
  try {
    const asset = await openAsset(http, url, ranged)
    const { message } = asset
    const partial = ranged && message.statusCode === 206
    if (!partial && message.statusCode !== 200) {
      message.destroy()
      throw new Error(`Release download failed (HTTP ${message.statusCode})`)
    }
    const source = partial ? ranges(http, asset.url, message, size) : message
    const output = createWriteStream(file, { flags: 'wx', mode: 0o600 })
    if (verifyWith === 'rhun') {
      await pipeline(source, output)
      return
    }
    const hash = createHash('sha256')
    await pipeline(
      source,
      new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk)
          callback(null, chunk)
        }
      }),
      output
    )
    return hash.digest('hex')
  } finally {
    http.dispose()
  }
}
