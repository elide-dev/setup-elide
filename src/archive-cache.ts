import * as core from '@actions/core'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { mkdir, mkdtemp, open, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ElideSetupActionOptions } from './options'
import { withSpan } from './telemetry'
import trust from './rhun-trust.json' with { type: 'json' }

// GitHub Actions cache v2. Store opaque compressed bytes, avoiding a second
// tar/compression pass and any extraction of cache-controlled paths. The
// 64-byte name is a lookup hint. Only Rhun authenticates the archive.
const schema = createHash('sha256')
  .update('setup-elide/rhun-archives-v1/sha256')
  .digest('hex')
const maxSize = 2 ** 31
const sha = /^[0-9a-f]{64}$/
const service = '/twirp/github.actions.results.api.v1.CacheService/'

async function request(method: string, key: string, size?: number) {
  const url = new URL(service + method, process.env.ACTIONS_RESULTS_URL)
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.actions.githubusercontent.com')
  )
    throw new Error('Unavailable cache service')
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.ACTIONS_RUNTIME_TOKEN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      key,
      version: schema,
      size_bytes: size?.toString()
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(5000)
  })
  if (!res.ok) throw new Error('Cache request failed')
  return (await res.json()) as Record<string, unknown>
}

function blobUrl(input: unknown) {
  const url = new URL(String(input))
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.blob.core.windows.net')
  )
    throw new Error('Unavailable cache storage')
  return url
}

async function restore(dir: string, key: string) {
  const entry = await request('GetCacheEntryDownloadURL', key)
  if (entry.ok !== true || (entry.matched_key ?? entry.matchedKey) !== key)
    return false
  const url = blobUrl(entry.signed_download_url ?? entry.signedDownloadUrl)
  const cancel = new AbortController()
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(30000)])
  async function range(start: number, end: number, total?: number) {
    const res = await fetch(url, {
      headers: { Range: 'bytes=' + start + '-' + end },
      redirect: 'error',
      signal
    })
    const contentRange = res.headers.get('content-range')
    const size = Number(contentRange?.split('/')[1])
    if (
      res.status !== 206 ||
      !Number.isSafeInteger(size) ||
      size <= 64 ||
      size > maxSize ||
      (total !== undefined && size !== total) ||
      contentRange !== 'bytes ' + start + '-' + end + '/' + size ||
      Number(res.headers.get('content-length')) !== end - start + 1 ||
      res.headers.has('content-encoding')
    ) {
      await res.body?.cancel()
      throw new Error('Invalid cache range')
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.length !== end - start + 1) throw new Error('Short cache range')
    return { bytes, size }
  }
  const header = await range(0, 63)
  const name = header.bytes.toString('latin1')
  if (!sha.test(name)) throw new Error('Malformed cache entry')
  // Claim disjoint ranges and write them in place. All workers must settle
  // before the file can be closed or the private directory removed.
  const block = 8 << 20
  let next = 64
  const file = await open(join(dir, name), 'wx', 0o600)
  async function worker() {
    try {
      while (next < header.size && !signal.aborted) {
        const start = next
        next += block
        const { bytes } = await range(
          start,
          Math.min(next, header.size) - 1,
          header.size
        )
        const { bytesWritten } = await file.write(
          bytes,
          0,
          bytes.length,
          start - 64
        )
        if (bytesWritten !== bytes.length) throw new Error('Short cache write')
      }
    } catch {
      cancel.abort()
    }
  }
  try {
    await Promise.all(Array.from({ length: 6 }, worker))
    signal.throwIfAborted()
  } finally {
    await file.close()
  }
  return true
}

async function save(dir: string, name: string, key: string) {
  const path = join(dir, name)
  const size = 64 + (await stat(path)).size
  if (size > maxSize) return
  const entry = await request('CreateCacheEntry', key)
  if (entry.ok !== true) return // Another job may have reserved this key.
  const upload = blobUrl(entry.signed_upload_url ?? entry.signedUploadUrl)
  const stream = Readable.from(
    (async function* () {
      yield Buffer.from(name)
      yield* createReadStream(path, { highWaterMark: 1 << 20 })
    })(),
    { objectMode: false }
  )
  try {
    const init = {
      method: 'PUT',
      body: Readable.toWeb(stream, {
        strategy: { highWaterMark: 2 << 20, size: bytes => bytes.byteLength }
      }) as ReadableStream<Uint8Array>,
      duplex: 'half',
      redirect: 'error' as const,
      signal: AbortSignal.timeout(30000),
      headers: {
        'Content-Length': String(size),
        'x-ms-blob-type': 'BlockBlob',
        'x-ms-version': '2021-12-02'
      }
    }
    const res = await fetch(upload, init)
    if (res.ok) await request('FinalizeCacheEntryUpload', key, size)
  } finally {
    stream.destroy()
  }
}

export async function withArchiveCache<T>(
  options: ElideSetupActionOptions,
  tag: string,
  work: string,
  install: (root?: string) => Promise<T>
): Promise<T> {
  const env = process.env
  const mode = env.ACTIONS_CACHE_MODE || 'write'
  if (
    !options.cache ||
    options.force ||
    options.no_cache ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    !env.ACTIONS_CACHE_SERVICE_V2 ||
    !env.ACTIONS_RUNTIME_TOKEN ||
    !env.ACTIONS_RESULTS_URL ||
    !['write', 'read', 'write-only'].includes(mode)
  )
    return install()

  const identity = [
    tag,
    trust.sha256,
    'strict-ci',
    options.os,
    options.arch,
    options.compression,
    ...options.components
  ]
  const prefix =
    'setup-elide-v1-' +
    createHash('sha256').update(JSON.stringify(identity)).digest('hex') +
    '-'
  const count = 1 + options.components.length
  const root = await mkdtemp(join(work, 'archives-')).catch(() => undefined)
  if (!root) return install()
  const dir = join(root, 'rhun-archives-v1')
  try {
    const start = performance.now()
    const hits = await withSpan('cache_restore', async () => {
      try {
        await mkdir(dir, { mode: 0o700 })
        if (mode === 'write-only') return 0
        let hits = 0
        for (let i = 0; i < count; i++) {
          if (await restore(dir, prefix + i)) hits++
        }
        return hits
      } catch {
        core.debug('Archive cache unavailable, using a direct install')
        return undefined
      }
    })
    if (hits === undefined || (!hits && mode === 'read')) return install()
    if (hits)
      core.info(
        '📦 Restored ' +
          hits +
          '/' +
          count +
          ' archives in ' +
          ((performance.now() - start) / 1000).toFixed(1) +
          's · verifying with Rhun'
      )
    let result: T
    try {
      result = await install(root)
    } catch (error) {
      if (!hits) throw error
      core.info('Retrying verified Rhun installation without the archive cache')
      return install()
    }
    if (hits < count && mode !== 'read') {
      await withSpan('cache_save', async () => {
        try {
          const files = (await readdir(dir, { withFileTypes: true }))
            .filter(f => f.isFile() && sha.test(f.name))
            .map(f => f.name)
            .sort()
          if (files.length === count) {
            for (const [i, name] of files.entries())
              await save(dir, name, prefix + i)
          }
        } catch {
          core.debug('Could not save verified archives')
        }
      })
    }
    return result
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() =>
      core.debug('Could not remove temporary archives')
    )
  }
}
