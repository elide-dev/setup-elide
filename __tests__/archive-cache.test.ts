import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withArchiveCache } from '../src/archive-cache'
import optionsFor from '../src/options'

const env = {
  RUNNER_ENVIRONMENT: 'github-hosted',
  ACTIONS_RESULTS_URL:
    'https://results-receiver.actions.githubusercontent.com/',
  ACTIONS_RUNTIME_TOKEN: 'fixture',
  ACTIONS_CACHE_SERVICE_V2: 'true',
  ACTIONS_CACHE_MODE: 'write'
}
const original = Object.fromEntries(
  Object.keys(env).map(key => [key, process.env[key]])
)
const realFetch = globalThis.fetch
const tag = 'v1.6.4'
const options = optionsFor({
  arch: 'amd64',
  cache: true,
  components: ['python']
})
const files = ['a'.repeat(64), 'b'.repeat(64)]
let root: string
let requests: string[]
let saved: Map<string, Buffer>
let authorized: boolean[]
let commits: number

describe('cross-job archive cache', () => {
  beforeEach(async () => {
    Object.assign(process.env, env)
    root = await mkdtemp(join(tmpdir(), 'archive-cache-'))
    saved = new Map()
    requests = []
    authorized = []
    commits = 0
    globalThis.fetch = (async (url: URL, init: RequestInit) => {
      const token = new Headers(init.headers).get('authorization')
      const method = url.pathname.split('/').pop()!
      requests.push(method)
      if (url.hostname === 'cache.blob.core.windows.net') {
        authorized.push(token === null)
        if (init.method === 'PUT') {
          saved.set(
            method,
            Buffer.from(await new Response(init.body).arrayBuffer())
          )
          return new Response(null, { status: 201 })
        }
        const bytes = saved.get(method)!
        const range = new Headers(init.headers).get('Range')!
        const [start, end] = range.slice(6).split('-').map(Number)
        const part = bytes.subarray(start, end + 1)
        if (start === 64) await new Promise(resolve => setTimeout(resolve, 2))
        return new Response(part, {
          status: 206,
          headers: {
            'content-length': String(part.length),
            'content-range': 'bytes ' + start + '-' + end + '/' + bytes.length
          }
        })
      }
      authorized.push(token === 'Bearer fixture')
      const { key, size_bytes } = JSON.parse(String(init.body))
      const blob = 'https://cache.blob.core.windows.net/' + key
      if (method === 'GetCacheEntryDownloadURL')
        return Response.json({
          ok: saved.has(key),
          matched_key: key,
          signed_download_url: blob
        })
      if (method === 'CreateCacheEntry')
        return Response.json({ ok: !saved.has(key), signed_upload_url: blob })
      if (
        method === 'FinalizeCacheEntryUpload' &&
        Number(size_bytes) === saved.get(key)?.length
      )
        commits++
      return Response.json({ ok: true })
    }) as unknown as typeof fetch
  })
  afterEach(async () => {
    globalThis.fetch = realFetch
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  })

  async function seed() {
    await withArchiveCache(options, tag, root, async dir => {
      for (const name of files)
        await writeFile(join(dir!, 'rhun-archives-v1', name), 'data-' + name)
      await writeFile(join(dir!, 'release.gpg'), 'private')
      await writeFile(join(dir!, 'rhun-archives-v1', 'extra'), 'private')
    })
    expect(commits).toBe(2)
  }

  it('round trips only the selected archives and isolates the service token', async () => {
    await seed()
    const data = await withArchiveCache(options, tag, root, async dir => {
      if (!dir) return []
      return Promise.all(
        files.map(name => readFile(join(dir, 'rhun-archives-v1', name), 'utf8'))
      )
    })
    expect(data).toEqual(files.map(name => 'data-' + name))
    expect(authorized.every(Boolean)).toBe(true)
    expect(commits).toBe(2)
    expect(await readdir(root)).toEqual([])
    process.env.ACTIONS_CACHE_MODE = 'read'
    for (const change of [
      { compression: 'gzip' as const },
      { components: [] },
      { arch: 'aarch64' as const }
    ]) {
      expect(
        await withArchiveCache(
          { ...options, arch: 'amd64', ...change },
          tag,
          root,
          async dir => !!dir
        )
      ).toBe(false)
    }
    expect(
      await withArchiveCache(options, 'v1.6.5', root, async dir => !!dir)
    ).toBe(false)
  })

  it('writes out-of-order ranges at the exact archive offsets', async () => {
    await seed()
    const bytes = Buffer.concat([
      Buffer.from(files[0]),
      Buffer.alloc(8 << 20, 65),
      Buffer.from('tail')
    ])
    saved.set([...saved.keys()][0], bytes)
    const restored = await withArchiveCache(
      options,
      tag,
      root,
      async dir => dir && readFile(join(dir, 'rhun-archives-v1', files[0]))
    )
    expect(restored?.equals(bytes.subarray(64))).toBe(true)
  })

  it('bypasses storage on policy opt-out or self-hosted jobs', async () => {
    for (const change of [
      { cache: false },
      { force: true },
      { no_cache: true }
    ]) {
      expect(
        await withArchiveCache(
          { ...options, ...change },
          tag,
          root,
          async dir => !!dir
        )
      ).toBe(false)
    }
    process.env.RUNNER_ENVIRONMENT = 'self-hosted'
    expect(await withArchiveCache(options, tag, root, async dir => !!dir)).toBe(
      false
    )
    expect(requests).toEqual([])
  })

  it('retries a rejected cache entry once without cached data and refuses path names', async () => {
    await seed()
    const seen: boolean[] = []
    await withArchiveCache(options, tag, root, async dir => {
      seen.push(!!dir)
      if (dir) throw new Error('Rhun rejected data')
    })
    expect(seen).toEqual([true, false])
    for (const data of saved.values()) data.write('../')
    expect(await withArchiveCache(options, tag, root, async dir => !!dir)).toBe(
      false
    )
    expect(await readdir(root)).toEqual([])
  })

  it('rejects unexpected cache service and storage origins before sending data', async () => {
    process.env.ACTIONS_RESULTS_URL = 'https://example.invalid/'
    expect(await withArchiveCache(options, tag, root, async dir => !!dir)).toBe(
      false
    )
    expect(requests).toEqual([])
    process.env.ACTIONS_RESULTS_URL = env.ACTIONS_RESULTS_URL
    let calls = 0
    globalThis.fetch = (async (_url: URL, init: RequestInit) => {
      calls++
      const { key } = JSON.parse(String(init.body))
      return Response.json({
        ok: true,
        matched_key: key,
        signed_download_url: 'https://example.invalid/'
      })
    }) as unknown as typeof fetch
    expect(await withArchiveCache(options, tag, root, async dir => !!dir)).toBe(
      false
    )
    expect(calls).toBe(1)
  })

  it('discards incomplete restores if the storage server ignores a range', async () => {
    await seed()
    const serve = globalThis.fetch
    let ignored = false
    globalThis.fetch = (async (url: URL, init: RequestInit) => {
      if (new Headers(init.headers).get('Range')?.startsWith('bytes=64-')) {
        ignored = true
        return new Response('entire blob', { status: 200 })
      }
      return serve(url, init)
    }) as unknown as typeof fetch
    expect(await withArchiveCache(options, tag, root, async dir => !!dir)).toBe(
      false
    )
    expect(ignored).toBe(true)
    expect(await readdir(root)).toEqual([])
  })

  it('keeps the installation if reservation fails after a miss', async () => {
    process.env.ACTIONS_CACHE_MODE = 'write-only'
    let attempted = false
    globalThis.fetch = (async () => {
      attempted = true
      return new Response(null, { status: 503 })
    }) as unknown as typeof fetch
    const result = await withArchiveCache(options, tag, root, async dir => {
      for (const name of files)
        await writeFile(join(dir!, 'rhun-archives-v1', name), 'data')
      return 'installed'
    })
    expect(result).toBe('installed')
    expect(attempted).toBe(true)
    expect(await readdir(root)).toEqual([])
  })

  it('keeps a verified install when another writer wins or the service fails', async () => {
    await seed()
    process.env.ACTIONS_CACHE_MODE = 'write-only'
    await seed()
    process.env.ACTIONS_CACHE_MODE = 'write'
    globalThis.fetch = (async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    expect(await withArchiveCache(options, tag, root, async dir => !!dir)).toBe(
      false
    )
  })
})
