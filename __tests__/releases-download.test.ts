import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
  spyOn,
  mock
} from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, delimiter } from 'node:path'
import { tmpdir } from 'node:os'

// Mock functions
const debugMock = jest.fn()
const infoMock = jest.fn()
const errorMock = jest.fn()
const warningMock = jest.fn()
const setFailedMock = jest.fn()
const whichMock = jest.fn().mockResolvedValue('')
const mvMock = jest.fn().mockResolvedValue(undefined)
const downloadToolMock = jest.fn().mockResolvedValue('/tmp/elide.tgz')
const extractTarMock = jest.fn().mockResolvedValue('/opt/elide')
const extractZipMock = jest.fn().mockResolvedValue('/opt/elide')
const cacheDirMock = jest.fn().mockResolvedValue('/cache/elide')
const findMock = jest.fn().mockReturnValue('')
const obtainVersionMock = jest.fn().mockResolvedValue('1.0.0')
const getOctokitMock = jest.fn()
const requestMock = jest.fn().mockResolvedValue({
  data: { tag_name: '1.0.0', name: 'Elide 1.0.0' }
})

mock.module('@actions/core', () => ({
  debug: debugMock,
  info: infoMock,
  error: errorMock,
  warning: warningMock,
  getInput: jest.fn().mockReturnValue(''),
  setFailed: setFailedMock,
  setOutput: jest.fn(),
  addPath: jest.fn()
}))
mock.module('@actions/io', () => ({
  which: whichMock,
  mv: mvMock,
  cp: jest.fn(),
  rmRF: jest.fn(),
  mkdirP: jest.fn()
}))
mock.module('../src/extract', () => ({ extractTar: extractTarMock }))
mock.module('@actions/tool-cache', () => ({
  downloadTool: downloadToolMock,
  extractTar: extractTarMock,
  extractZip: extractZipMock,
  cacheDir: cacheDirMock,
  find: findMock
}))
mock.module('@actions/github', () => ({
  getOctokit: getOctokitMock
}))
mock.module('octokit', () => ({
  Octokit: class {
    request = requestMock
  }
}))
mock.module('../src/command', () => ({
  obtainVersion: obtainVersionMock,
  elideInfo: jest.fn()
}))

const digestOf = (value: string) =>
  createHash('sha256').update(value).digest('hex')
const testBuilder = `#!/bin/sh
set -eu
test -x "$0"
test ! -x installer.exe
test "$*" = "--verify release.gpg installer.exe"
test -s release.gpg
grep -q '^# signed$' installer.exe
`
const oldPrefix = '#!/bin/sh\n# legacy\n'
const oldBuilder = testBuilder + '# older builder\n'
mock.module('../src/rhun-trust.json', () => ({
  default: {
    builder: 'https://example.org/rhun.exe',
    sha256: digestOf(testBuilder),
    legacy: {
      builder: 'https://example.org/legacy/rhun.exe',
      sha256: digestOf(oldBuilder),
      stageBytes: oldPrefix.length,
      stageSha256: digestOf(oldPrefix)
    },
    publicKey: Buffer.from('test key').toString('base64')
  }
}))

const {
  downloadRelease,
  resolveLatestVersion,
  resolveVersionByTag,
  toSemverCacheKey
} = await import('../src/releases')
const { default: optionsFor } = await import('../src/options')
// Exercise archive selection independently of the action's default installer.
const buildOptions = (opts: Parameters<typeof optionsFor>[0]) =>
  optionsFor({ installer: 'archive', ...opts })

describe('resolveLatestVersion', () => {
  beforeEach(() => {
    requestMock.mockClear()
    getOctokitMock.mockClear()
    requestMock.mockResolvedValue({
      data: { tag_name: '1.0.0', name: 'Elide 1.0.0' }
    })
  })

  it('should resolve without a token using Octokit', async () => {
    const result = await resolveLatestVersion()
    expect(result.tag_name).toBe('1.0.0')
    expect(result.name).toBe('Elide 1.0.0')
    expect(result.userProvided).toBe(false)
  })

  it('should use github.getOctokit when token is provided', async () => {
    getOctokitMock.mockReturnValue({ request: requestMock })
    const result = await resolveLatestVersion('ghp_test_token')
    expect(getOctokitMock).toHaveBeenCalledWith('ghp_test_token')
    expect(result.userProvided).toBe(true)
  })

  it('should retry on transient failure and succeed', async () => {
    requestMock
      .mockRejectedValueOnce(new Error('rate limit exceeded'))
      .mockResolvedValueOnce({
        data: { tag_name: '2.0.0', name: 'Elide 2.0.0' }
      })
    const result = await resolveLatestVersion()
    expect(result.tag_name).toBe('2.0.0')
    expect(requestMock).toHaveBeenCalledTimes(2)
    expect(warningMock).toHaveBeenCalledWith(
      expect.stringContaining('Retrying')
    )
  })

  it('should throw after exhausting retries', async () => {
    requestMock.mockRejectedValue(new Error('quota exhausted'))
    await expect(resolveLatestVersion()).rejects.toThrow('quota exhausted')
    expect(requestMock).toHaveBeenCalledTimes(3)
    expect(errorMock).toHaveBeenCalledWith(
      expect.stringContaining('rate limit'),
      expect.objectContaining({ title: 'Rate Limited' })
    )
  })

  it('should warn when no token is provided', async () => {
    await resolveLatestVersion()
    expect(warningMock).toHaveBeenCalledWith(
      expect.stringContaining('No GitHub token provided')
    )
  })
})

// resolveVersionByTag's retry loop sleeps for real between attempts; run the
// callback with setTimeout firing immediately so retry tests don't pay that
// delay in wall-clock time.
async function withInstantRetryDelay<T>(fn: () => Promise<T>): Promise<T> {
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((cb: () => void) => {
    cb()
    return 0 as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  try {
    return await fn()
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

describe('resolveVersionByTag', () => {
  beforeEach(() => {
    requestMock.mockClear()
    getOctokitMock.mockClear()
    warningMock.mockClear()
    debugMock.mockClear()
  })

  it('should resolve a tag with matching assets', async () => {
    requestMock.mockResolvedValue({
      data: {
        tag_name: '1.4.1+20260716',
        name: 'Elide 1.4.1+20260716',
        assets: [
          {
            name: 'elide.linux-amd64.tgz',
            browser_download_url:
              'https://github.com/elide-dev/elide/releases/download/1.4.1%2B20260716/elide.linux-amd64.tgz'
          }
        ]
      }
    })
    const result = await resolveVersionByTag('1.4.1+20260716', 'ghp_test')
    expect(result.tag_name).toBe('1.4.1+20260716')
    expect(result.userProvided).toBe(true)
    expect(result.assets).toHaveLength(1)
    expect(result.assets?.[0].name).toBe('elide.linux-amd64.tgz')
  })

  it('should warn when no token is provided', async () => {
    requestMock.mockResolvedValue({ data: { tag_name: 'x', assets: [] } })
    await resolveVersionByTag('nightly-20260328')
    expect(warningMock).toHaveBeenCalledWith(
      expect.stringContaining('No GitHub token provided')
    )
  })

  it('should retry on transient failure and succeed', async () => {
    requestMock
      .mockRejectedValueOnce(new Error('rate limit exceeded'))
      .mockResolvedValueOnce({
        data: { tag_name: 'nightly-20260328', assets: [] }
      })
    const result = await withInstantRetryDelay(() =>
      resolveVersionByTag('nightly-20260328')
    )
    expect(result.tag_name).toBe('nightly-20260328')
    expect(requestMock).toHaveBeenCalledTimes(2)
  })

  it('should fall back immediately on a definitive not-found, without throwing', async () => {
    requestMock.mockRejectedValue(
      Object.assign(new Error('Not Found'), { status: 404 })
    )
    const result = await resolveVersionByTag('1.4.1+20260716')
    expect(result).toEqual({ tag_name: '1.4.1+20260716', userProvided: true })
    expect(requestMock).toHaveBeenCalledTimes(1)
  })

  it('should fall back after exhausting retries on transient errors, without throwing', async () => {
    requestMock.mockRejectedValue(new Error('quota exhausted'))
    const result = await withInstantRetryDelay(() =>
      resolveVersionByTag('1.4.1+20260716')
    )
    expect(result).toEqual({ tag_name: '1.4.1+20260716', userProvided: true })
    expect(requestMock).toHaveBeenCalledTimes(3)
  })
})

describe('toSemverCacheKey', () => {
  it('should pass through valid semver', () => {
    expect(toSemverCacheKey('1.0.0')).toBe('1.0.0')
    expect(toSemverCacheKey('1.0.0-beta10')).toBe('1.0.0-beta10')
    expect(toSemverCacheKey('1.0.0-alpha9')).toBe('1.0.0-alpha9')
    expect(toSemverCacheKey('2.1.3')).toBe('2.1.3')
  })

  it('should convert nightly tags to semver prerelease', () => {
    expect(toSemverCacheKey('nightly-20260328')).toBe('0.0.0-nightly.20260328')
    expect(toSemverCacheKey('nightly-2026-03-28')).toBe(
      '0.0.0-nightly.20260328'
    )
    expect(toSemverCacheKey('nightly-20251231')).toBe('0.0.0-nightly.20251231')
  })

  it('should pass through unknown formats unchanged', () => {
    expect(toSemverCacheKey('dev')).toBe('dev')
    expect(toSemverCacheKey('custom-build')).toBe('custom-build')
  })
})

describe('downloadRelease', () => {
  beforeEach(() => {
    debugMock.mockClear()
    infoMock.mockClear()
    errorMock.mockClear()
    warningMock.mockClear()
    setFailedMock.mockClear()
    whichMock.mockClear()
    downloadToolMock.mockClear()
    extractTarMock.mockClear()
    extractZipMock.mockClear()
    cacheDirMock.mockClear()
    findMock.mockClear()
    obtainVersionMock.mockClear()
    requestMock.mockClear()
    mvMock.mockClear()

    whichMock.mockResolvedValue('')
    downloadToolMock.mockResolvedValue('/tmp/elide.tgz')
    extractTarMock.mockResolvedValue('/opt/elide')
    extractZipMock.mockResolvedValue('/opt/elide')
    cacheDirMock.mockResolvedValue('/cache/elide')
    findMock.mockReturnValue('')
    obtainVersionMock.mockResolvedValue('1.0.0')
    requestMock.mockImplementation(async (_endpoint, params) => {
      if (params.tag)
        throw Object.assign(new Error('Not Found'), { status: 404 })
      return { data: { tag_name: '1.0.0', name: 'Elide 1.0.0' } }
    })
  })

  it('should download and cache a release for latest version', async () => {
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: 'latest'
    })
    const result = await downloadRelease(options)
    expect(downloadToolMock).toHaveBeenCalled()
    expect(cacheDirMock).toHaveBeenCalled()
    expect(result.version.tag_name).toBe('1.0.0')
  })

  it('should download a specific version', async () => {
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: '1.2.3'
    })
    const result = await downloadRelease(options)
    expect(downloadToolMock).toHaveBeenCalled()
    expect(result.version.tag_name).toBe('1.2.3')
    expect(result.version.userProvided).toBe(true)
  })

  it('should resolve a build-metadata pin via GitHub API and prefer the matching asset URL', async () => {
    requestMock.mockResolvedValue({
      data: {
        tag_name: '1.4.1+20260716',
        name: 'Elide 1.4.1+20260716',
        assets: [
          {
            name: 'elide.linux-amd64.tgz',
            browser_download_url:
              'https://github.com/elide-dev/elide/releases/download/tag/elide.linux-amd64.tgz'
          }
        ]
      }
    })
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: '1.4.1+20260716'
    })
    const result = await downloadRelease(options)
    expect(requestMock).toHaveBeenCalled()
    expect(downloadToolMock).toHaveBeenCalledWith(
      'https://github.com/elide-dev/elide/releases/download/tag/elide.linux-amd64.tgz'
    )
    expect(result.version.tag_name).toBe('1.4.1+20260716')
  })

  it('should prefer a tgz release asset even when xz is available locally but no txz asset was published', async () => {
    whichMock.mockResolvedValue('/usr/bin/xz')
    requestMock.mockResolvedValue({
      data: {
        tag_name: '1.4.1+20260716',
        name: 'Elide 1.4.1+20260716',
        assets: [
          {
            name: 'elide.linux-amd64.tgz',
            browser_download_url:
              'https://github.com/elide-dev/elide/releases/download/tag/elide.linux-amd64.tgz'
          }
        ]
      }
    })
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: '1.4.1+20260716'
    })
    const result = await downloadRelease(options)
    expect(downloadToolMock).toHaveBeenCalledWith(
      'https://github.com/elide-dev/elide/releases/download/tag/elide.linux-amd64.tgz'
    )
    expect(result.version.tag_name).toBe('1.4.1+20260716')
  })

  it('should NOT call the GitHub API for a "+"-containing pin that is not semver-shaped', async () => {
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: 'myfork+patch1'
    })
    await downloadRelease(options)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('should fall back to the CDN URL when the build-metadata tag lookup fails', async () => {
    requestMock.mockRejectedValue(
      Object.assign(new Error('Not Found'), { status: 404 })
    )
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: '1.4.1+20260716'
    })
    const result = await downloadRelease(options)
    expect(downloadToolMock).toHaveBeenCalledWith(
      expect.stringContaining('elide.zip/artifacts')
    )
    expect(result.version.tag_name).toBe('1.4.1+20260716')
  })

  it('can skip API lookup for a plain semver pin with verification off', async () => {
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      verify: 'false',
      version: '1.2.3'
    })
    await downloadRelease(options)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('should use a cached copy when available', async () => {
    findMock.mockReturnValue('/cached/elide')
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: '1.0.0'
    })
    const result = await downloadRelease(options)
    expect(downloadToolMock).not.toHaveBeenCalled()
    expect(result.elideBin).toContain('/cached/elide')
  })

  it('should skip cache when no_cache is true', async () => {
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: '1.0.0',
      no_cache: true
    })
    await downloadRelease(options)
    expect(downloadToolMock).toHaveBeenCalled()
    expect(cacheDirMock).not.toHaveBeenCalled()
  })

  it('should handle custom_url downloads', async () => {
    downloadToolMock.mockResolvedValue('/tmp/custom.tgz')
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: 'latest',
      custom_url: 'https://example.com/elide-custom.tgz',
      version_tag: 'custom-1'
    })
    const result = await downloadRelease(options)
    expect(downloadToolMock).toHaveBeenCalledWith(
      'https://example.com/elide-custom.tgz'
    )
    expect(result.version.userProvided).toBe(true)
  })

  it('should detect txz custom_url archive type', async () => {
    downloadToolMock.mockResolvedValue('/tmp/custom.txz')
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: 'latest',
      custom_url: 'https://example.com/elide.txz'
    })
    await downloadRelease(options)
    expect(extractTarMock).toHaveBeenCalledWith(
      '/tmp/custom.txz',
      expect.any(String),
      process.platform === 'linux'
        ? true
        : ['xJ', '--strip-components=1', '--no-same-owner']
    )
  })

  it('should detect zip custom_url archive type', async () => {
    downloadToolMock.mockResolvedValue('/tmp/custom.zip')
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: 'latest',
      custom_url: 'https://example.com/elide.zip'
    })
    await downloadRelease(options)
    expect(downloadToolMock).toHaveBeenCalled()
  })

  it('should use zip extraction for Windows', async () => {
    const options = buildOptions({
      os: 'windows',
      arch: 'amd64',
      version: '1.0.0'
    })
    const result = await downloadRelease(options)
    expect(extractZipMock).toHaveBeenCalled()
    expect(result.version.tag_name).toBe('1.0.0')
  })

  it('should handle download failure', async () => {
    downloadToolMock.mockRejectedValue(new Error('network error'))
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: '1.0.0'
    })
    await expect(downloadRelease(options)).rejects.toThrow('network error')
    expect(cacheDirMock).not.toHaveBeenCalled()
  })

  it('should handle custom_url download failure', async () => {
    downloadToolMock.mockRejectedValue(new Error('custom download failed'))
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: 'latest',
      custom_url: 'https://example.com/bad.tgz'
    })
    await expect(downloadRelease(options)).rejects.toThrow(
      'custom download failed'
    )
    expect(cacheDirMock).not.toHaveBeenCalled()
  })

  it('fails closed on extraction failure', async () => {
    extractTarMock.mockRejectedValue(new Error('tar failed'))
    const options = buildOptions({
      os: 'linux',
      arch: 'amd64',
      version: '1.0.0'
    })
    await expect(downloadRelease(options)).rejects.toThrow('tar failed')
    expect(cacheDirMock).not.toHaveBeenCalled()
  })

  // --- Toolchain caching tests (Classic + 1.0) ---

  describe('toolchain caching (Elide 1.0)', () => {
    it('first run should download, extract, and cache', async () => {
      findMock.mockReturnValue('')
      const options = buildOptions({
        os: 'linux',
        arch: 'amd64',
        version: '1.0.0'
      })
      const result = await downloadRelease(options)

      // Should probe the cache first
      expect(findMock).toHaveBeenCalledWith('elide-release', '1.0.0', 'amd64')
      // Cache miss → download
      expect(downloadToolMock).toHaveBeenCalled()
      // Extract
      expect(extractTarMock).toHaveBeenCalled()
      // Store in cache
      expect(cacheDirMock).toHaveBeenCalledWith(
        expect.any(String),
        'elide-release',
        '1.0.0',
        'amd64'
      )
      expect(result.version.tag_name).toBe('1.0.0')
    })

    it('second run should use cached copy without downloading', async () => {
      findMock.mockReturnValue('/cache/tools/elide/1.0.0/amd64')
      const options = buildOptions({
        os: 'linux',
        arch: 'amd64',
        version: '1.0.0'
      })
      const result = await downloadRelease(options)

      // Should probe cache and find it
      expect(findMock).toHaveBeenCalledWith('elide-release', '1.0.0', 'amd64')
      // Should NOT download or extract
      expect(downloadToolMock).not.toHaveBeenCalled()
      expect(extractTarMock).not.toHaveBeenCalled()
      expect(cacheDirMock).not.toHaveBeenCalled()
      // Should use cached paths
      expect(result.elideBin).toBe('/cache/tools/elide/1.0.0/amd64/bin')
      expect(infoMock).toHaveBeenCalledWith(
        expect.stringContaining('Using cached copy')
      )
    })
  })

  describe('toolchain caching (Elide Classic)', () => {
    it('first run should download and cache classic version', async () => {
      findMock.mockReturnValue('')
      const options = buildOptions({
        os: 'linux',
        arch: 'amd64',
        version: '1.0.0-beta10'
      })
      const result = await downloadRelease(options)

      expect(findMock).toHaveBeenCalledWith(
        'elide-release',
        '1.0.0-beta10',
        'amd64'
      )
      expect(downloadToolMock).toHaveBeenCalled()
      expect(cacheDirMock).toHaveBeenCalledWith(
        expect.any(String),
        'elide-release',
        '1.0.0-beta10',
        'amd64'
      )
      expect(result.version.tag_name).toBe('1.0.0-beta10')
    })

    it('second run should use cached classic version', async () => {
      findMock.mockReturnValue('/cache/tools/elide/1.0.0-beta10/amd64')
      const options = buildOptions({
        os: 'linux',
        arch: 'amd64',
        version: '1.0.0-beta10'
      })
      const result = await downloadRelease(options)

      expect(findMock).toHaveBeenCalledWith(
        'elide-release',
        '1.0.0-beta10',
        'amd64'
      )
      expect(downloadToolMock).not.toHaveBeenCalled()
      expect(extractTarMock).not.toHaveBeenCalled()
      expect(cacheDirMock).not.toHaveBeenCalled()
      expect(result.elideBin).toBe('/cache/tools/elide/1.0.0-beta10/amd64/bin')
      expect(infoMock).toHaveBeenCalledWith(
        expect.stringContaining('Using cached copy')
      )
    })

    it('should cache alpha versions separately', async () => {
      findMock.mockReturnValue('')
      const options = buildOptions({
        os: 'darwin',
        arch: 'aarch64',
        version: '1.0.0-alpha9'
      })
      await downloadRelease(options)

      expect(findMock).toHaveBeenCalledWith(
        'elide-release',
        '1.0.0-alpha9',
        'aarch64'
      )
      expect(cacheDirMock).toHaveBeenCalledWith(
        expect.any(String),
        'elide-release',
        '1.0.0-alpha9',
        'aarch64'
      )
    })
  })

  describe('toolchain caching (cross-version isolation)', () => {
    it('classic and 1.0 should not share cache entries', async () => {
      // Simulate 1.0 cached but classic not
      findMock.mockImplementation(
        (_name: string, version: string, _arch: string) => {
          if (version === '1.0.0') return '/cache/tools/elide/1.0.0/amd64'
          return '' // classic not cached
        }
      )

      const classicOpts = buildOptions({
        os: 'linux',
        arch: 'amd64',
        version: '1.0.0-beta10'
      })
      await downloadRelease(classicOpts)
      // Classic should still download (no cache hit)
      expect(downloadToolMock).toHaveBeenCalled()

      downloadToolMock.mockClear()
      extractTarMock.mockClear()

      const modernOpts = buildOptions({
        os: 'linux',
        arch: 'amd64',
        version: '1.0.0'
      })
      await downloadRelease(modernOpts)
      // 1.0 should use cache (no download)
      expect(downloadToolMock).not.toHaveBeenCalled()
    })

    it('nightly versions should use semver cache keys', async () => {
      findMock.mockReturnValue('')
      requestMock.mockResolvedValue({
        data: { tag_name: 'nightly-20260328', name: 'Nightly' }
      })
      const options = buildOptions({
        os: 'linux',
        arch: 'amd64',
        version: 'latest'
      })
      await downloadRelease(options)

      // find should be called with the semver cache key, not the raw tag
      expect(findMock).toHaveBeenCalledWith(
        'elide-release',
        '0.0.0-nightly.20260328',
        'amd64'
      )
      // cacheDir should also use the semver key
      expect(cacheDirMock).toHaveBeenCalledWith(
        expect.any(String),
        'elide-release',
        '0.0.0-nightly.20260328',
        'amd64'
      )
    })

    it('second run with nightly should hit cache', async () => {
      findMock.mockReturnValue(
        '/cache/tools/elide/0.0.0-nightly.20260328/amd64'
      )
      requestMock.mockResolvedValue({
        data: { tag_name: 'nightly-20260328', name: 'Nightly' }
      })
      const options = buildOptions({
        os: 'linux',
        arch: 'amd64',
        version: 'latest'
      })
      const result = await downloadRelease(options)

      expect(findMock).toHaveBeenCalledWith(
        'elide-release',
        '0.0.0-nightly.20260328',
        'amd64'
      )
      expect(downloadToolMock).not.toHaveBeenCalled()
      expect(result.cached).toBe(true)
      expect(result.elideBin).toBe(
        '/cache/tools/elide/0.0.0-nightly.20260328/amd64/bin'
      )
    })

    it('different architectures should not share cache', async () => {
      findMock.mockImplementation(
        (_name: string, _version: string, arch: string) => {
          if (arch === 'amd64') return '/cache/tools/elide/1.0.0/amd64'
          return ''
        }
      )

      const arm64Opts = buildOptions({
        os: 'darwin',
        arch: 'aarch64',
        version: '1.0.0'
      })
      await downloadRelease(arm64Opts)
      // arm64 should download (no cache for this arch)
      expect(downloadToolMock).toHaveBeenCalled()
      expect(findMock).toHaveBeenCalledWith('elide-release', '1.0.0', 'aarch64')
    })
  })
})

const { releaseDigests, verifyRelease } = await import('../src/attestation')
const { selectArchives, cachedRelease } = await import('../src/archives')

describe('official release archives', () => {
  const tag = 'v1.6.4'
  const base = 'elide.linux-amd64.tgz'
  const python = 'elide.python.linux-amd64.tgz'
  const assets = [base, python].map(name => ({
    name,
    browser_download_url: 'https://example.org/' + name
  }))
  const release = { tag_name: tag, immutable: true, assets }
  const statement = {
    predicateType: 'https://in-toto.io/attestation/release/v0.2',
    predicate: { repository: 'elide-dev/elide', tag },
    subject: assets.map(({ name }) => ({
      name,
      digest: { sha256: createHash('sha256').update(name).digest('hex') }
    }))
  }
  const signed = (claims = statement) =>
    JSON.stringify({ verificationResult: { statement: claims } })
  const options = buildOptions({
    version: '1.6.4',
    os: 'linux',
    arch: 'amd64',
    components: ['python'],
    token: 'test',
    verify: 'true'
  })
  const original = {
    PATH: process.env.PATH,
    RUNNER_TOOL_CACHE: process.env.RUNNER_TOOL_CACHE
  }
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'setup-elide-test-'))
    process.env.RUNNER_TOOL_CACHE = root
    process.env.PATH = root + delimiter + original.PATH
    // Stand in for gh's trust service. Exercise the real CLI arguments and digest checks.
    await writeFile(
      join(root, 'gh'),
      `#!/bin/sh
[ "$*" = "release verify v1.6.4 --repo github.com/elide-dev/elide --format json" ] || exit 1
[ "$GH_TOKEN" = test ] || exit 2
echo '${signed()}'
`,
      { mode: 0o755 }
    )
    getOctokitMock.mockReturnValue({ request: requestMock })
    requestMock.mockClear().mockResolvedValue({ data: release })
    downloadToolMock
      .mockClear()
      .mockImplementation(async (url: string, file: string) => {
        await writeFile(file, url.split('/').pop()!)
        return file
      })
    extractTarMock
      .mockClear()
      .mockImplementation(async (file: string, dir: string) => {
        if (file.endsWith(python)) {
          await mkdir(join(dir, 'conf/components'), { recursive: true })
          await writeFile(
            join(dir, 'conf/components/python'),
            'version=1.6.4\nplatform=linux-amd64\n'
          )
        }
        await mkdir(join(dir, 'bin'), { recursive: true })
        await writeFile(join(dir, 'bin/elide'), 'runtime')
        return dir
      })
  })
  afterEach(async () => {
    Object.assign(process.env, original)
    await rm(root, { recursive: true, force: true })
  })

  describe('verified Rhun bootstrap', () => {
    const rhun = optionsFor({ ...options, installer: undefined })
    const zip = 'elide.linux-amd64.zip'
    const overlay = 'elide.python.linux-amd64.zip'
    const cdn = 'https://dl.elide.dev/artifacts/release/1.6.4/'
    const github =
      'https://github.com/elide-dev/elide/releases/download/v1.6.4/'
    const plan = {
      signed: true,
      jobs: 4,
      url: cdn + zip,
      name: 'Elide',
      version: '1.6.4',
      os: 'linux',
      arch: 'amd64',
      add_path: false,
      register: false,
      telemetry: null,
      format: 'zip',
      sha256: digestOf(zip),
      components: [
        {
          name: 'python',
          url: github + overlay,
          format: 'zip',
          sha256: digestOf(overlay)
        }
      ]
    }
    let builder: string, json: string, signedInstaller: boolean, legacy: boolean
    beforeEach(async () => {
      legacy = false
      builder = testBuilder
      signedInstaller = true
      json = JSON.stringify(plan)
      const zipAssets = [zip, overlay].map(name => ({
        name,
        browser_download_url: 'https://example.org/' + name
      }))
      requestMock.mockResolvedValue({ data: { ...release, assets: zipAssets } })
      const subject = zipAssets.map(({ name }) => ({
        name,
        digest: { sha256: digestOf(name) }
      }))
      await writeFile(
        join(root, 'gh'),
        `#!/bin/sh\necho '${signed({ ...statement, subject })}'\n`
      )
      downloadToolMock.mockImplementation(async (url: string, file: string) => {
        const name = url.split('/').pop()!
        const script = `${legacy ? oldPrefix : '#!/bin/sh\n'}${signedInstaller ? '# signed' : '# unsigned'}
set -eu
test -x "$0"
test "$1 $2 $3 $4" = "--noninteractive --no-banner --no-path --no-telemetry"
test "$INSTALLER_TELEMETRY" = 0
test -z "\${GITHUB_TOKEN-}\${GITHUB_OUTPUT-}"
home=\${5#--install-dir=}
case "$6" in --mbps=100|--mbps=1000) ;; *) exit 1 ;; esac
shift 6
${legacy ? '' : 'test "$1" = --github; shift'}
test "$1" = --with-python
shift
if [ "$1" = --plan ]; then
  test "$2" = --json
  test ! -e "$HOME/planned"
  touch "$HOME/planned"
  echo '${json}'
  exit
fi
test -e "$HOME/planned"
test "$1" = --jobs=4
test "$2" = --install-digest=${JSON.parse(json.startsWith('{') ? json : '{}').sha256}
${
  legacy
    ? 'test "$#" = 2'
    : `test "$#" = 3
test "$3" = --events=jsonl
echo '{"v":1,"event":"result","elapsed_ms":24,"ok":true}'`
}
mkdir -p "$home/bin" "$home/conf/components"
touch "$home/bin/elide"
printf 'version=1.6.4\\nplatform=linux-amd64\\n' >"$home/conf/components/python"
`
        await writeFile(
          file,
          name === 'rhun.exe'
            ? builder
            : name === 'installer.exe'
              ? script
              : name
        )
        return file
      })
    })
    for (const url of [
      'https://attacker.invalid/' + zip,
      github.replace('v1.6.4', 'v1.6.3') + zip,
      cdn + 'elide.linux-arm64.zip',
      cdn + 'elide.linux-amd64.txz',
      cdn + 'nested/' + zip
    ])
      it('rejects a plan for ' + url, async () => {
        json = JSON.stringify({ ...plan, url })
        await expect(downloadRelease(rhun)).rejects.toThrow(
          'signed plan does not match'
        )
      })
    it('uses the signed plan for mixed formats before downloading either archive', async () => {
      const runtime = zip.replace(/zip$/, 'tgz')
      const py = overlay.replace(/zip$/, 'txz')
      const names = [zip, overlay, runtime, py]
      requestMock.mockResolvedValue({
        data: {
          ...release,
          assets: names.map(name => ({
            name,
            browser_download_url: 'https://example.org/' + name
          }))
        }
      })
      const subject = names.map(name => ({
        name,
        digest: { sha256: digestOf(name) }
      }))
      await writeFile(
        join(root, 'gh'),
        `#!/bin/sh\necho '${signed({ ...statement, subject })}'\n`
      )
      json = JSON.stringify({
        ...plan,
        url: cdn + runtime,
        format: 'tgz',
        sha256: digestOf(runtime),
        components: [
          {
            name: 'python',
            url: github + py,
            format: 'txz',
            sha256: digestOf(py)
          }
        ]
      })
      expect((await downloadRelease(rhun)).verified).toBe(true)
      expect(downloadToolMock).toHaveBeenCalledTimes(2)
    })
    it('keeps authenticated proxy credentials out of the installer', async () => {
      const proxy = process.env.https_proxy
      try {
        process.env.https_proxy = 'https://user:secret@proxy.invalid:8443'
        await expect(downloadRelease(rhun)).rejects.toThrow(
          /^Rhun installation failed/
        )
        expect(cachedRelease(rhun, tag, true)).toBeUndefined()
      } finally {
        if (proxy === undefined) delete process.env.https_proxy
        else process.env.https_proxy = proxy
      }
    })
    it('rejects a missing GitHub subject before asking Rhun to install', async () => {
      await writeFile(join(root, 'gh'), `#!/bin/sh\necho '${signed()}'\n`)
      await expect(downloadRelease(rhun)).rejects.toThrow(
        'Missing signed release digest'
      )
      expect(cachedRelease(rhun, tag, true)).toBeUndefined()
    })
    it('authenticates the installer, checks ZIPs and reuses only its own cache', async () => {
      const first = await downloadRelease(rhun)
      expect(first).toMatchObject({
        cached: false,
        verified: true,
        native: true
      })
      expect(downloadToolMock).toHaveBeenCalledTimes(2)
      expect(downloadToolMock).toHaveBeenCalledWith(
        'https://dl.elide.dev/artifacts/release/1.6.4/installer/installer.exe',
        expect.any(String)
      )
      expect(extractZipMock).not.toHaveBeenCalled()
      expect(cachedRelease(options, tag, true)).toBeUndefined()
      expect((await downloadRelease(rhun)).cached).toBe(true)
      expect(downloadToolMock).toHaveBeenCalledTimes(2)
    })
    it('asks the legacy installer to select formats before downloading', async () => {
      legacy = true
      builder = oldBuilder
      json = JSON.stringify({ ...plan, format: 'txz' })
      await expect(downloadRelease(rhun)).rejects.toThrow(
        'signed plan does not match'
      )
      expect(downloadToolMock).toHaveBeenCalledTimes(3)
    })
    it('chooses the legacy builder for the same tag before backfill', async () => {
      legacy = true
      builder = oldBuilder
      expect((await downloadRelease(rhun)).verified).toBe(true)
      expect(downloadToolMock).toHaveBeenCalledWith(
        'https://example.org/legacy/rhun.exe',
        expect.any(String)
      )
      expect(downloadToolMock).toHaveBeenCalledTimes(3)
    })
    it('checks the legacy pin independently of the current one', async () => {
      legacy = true
      await expect(downloadRelease(rhun)).rejects.toThrow('builder SHA-256')
    })
    it('refuses a modified builder before executing it', async () => {
      builder = 'exit 0'
      await expect(downloadRelease(rhun)).rejects.toThrow('builder SHA-256')
      expect(cachedRelease(rhun, tag, true)).toBeUndefined()
    })
    it('rejects a failed installer signature check', async () => {
      signedInstaller = false
      await expect(downloadRelease(rhun)).rejects.toThrow(
        'signature verification failed'
      )
      expect(downloadToolMock).toHaveBeenCalledTimes(2)
    })
    it('rejects malformed plan output', async () => {
      json = '::error::do not echo this'
      await expect(downloadRelease(rhun)).rejects.toThrow(
        /^Invalid Rhun install plan$/
      )
    })
    for (const [field, value] of Object.entries({
      signed: false,
      name: 'Other',
      version: '1.2.3',
      arch: 'arm64',
      add_path: true,
      register: true,
      telemetry: 'enabled',
      format: 'unknown',
      jobs: 0,
      archive: 'offline',
      sha256: digestOf('different'),
      components: [{ ...plan.components[0], sha256: 'wrong' }]
    })) {
      it('checks the Rhun plan field ' + field, async () => {
        json = JSON.stringify({ ...plan, [field]: value })
        await expect(downloadRelease(rhun)).rejects.toThrow(
          'signed plan does not match'
        )
        expect(cachedRelease(rhun, tag, true)).toBeUndefined()
      })
    }
    it('rejects unverified archives and unsupported releases', async () => {
      const { installArchives } = await import('../src/archives')
      const { prepareRhun } = await import('../src/rhun')
      await expect(
        installArchives(rhun, { tag_name: tag, userProvided: true }, false)
      ).rejects.toThrow('verified release')
      await expect(prepareRhun(root, '../other')).rejects.toThrow(
        'versioned release'
      )
      expect(downloadToolMock).not.toHaveBeenCalled()
    })
    it('does not downgrade on a bootstrap download error', async () => {
      downloadToolMock.mockRejectedValueOnce(
        new Error('builder download failed')
      )
      await expect(downloadRelease(rhun)).rejects.toThrow(
        'builder download failed'
      )
      expect(cachedRelease(rhun, tag, true)).toBeUndefined()
    })
  })

  it('keeps the immutable selection and signed digests but checks fresh v1 bytes', async () => {
    const selection = {}
    const fallback = { ...options, installer: 'v1' as const, version: tag }
    const first = await downloadRelease(
      { ...options, installer: 'v2', version: 'latest' },
      selection
    ).catch(error => error)
    expect(first.message).toContain('builder SHA-256')
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect((await downloadRelease(fallback, selection)).verified).toBe(true)
    expect(requestMock).toHaveBeenCalledTimes(1)
    await writeFile(join(root, 'gh'), '#!/bin/sh\nexit 1\n')
    downloadToolMock.mockImplementationOnce(async (_: string, file: string) => {
      await writeFile(file, 'damaged')
      return file
    })
    await expect(
      downloadRelease({ ...fallback, force: true }, selection)
    ).rejects.toThrow('does not match')
    expect(requestMock).toHaveBeenCalledTimes(1)
  })

  it('prefers gzip by default and xz on request, with per-component fallback', () => {
    const tgz = { name: base, url: 'base.tgz' }
    const txz = { name: base.replace('.tgz', '.txz'), url: 'base.txz' }
    const overlay = { name: python, url: 'python.tgz' }
    const version = {
      tag_name: tag,
      userProvided: true,
      assets: [txz, tgz, overlay]
    }
    expect(selectArchives(options, version)).toEqual([tgz, overlay])
    expect(selectArchives({ ...options, compression: 'xz' }, version)).toEqual([
      txz,
      overlay
    ])
    expect(
      selectArchives({ ...options, compression: 'gzip' }, version)
    ).toEqual([tgz, overlay])
  })

  it.skipIf(process.platform !== 'linux')(
    'falls back to gzip when the runner has no xz decoder',
    async () => {
      const txz = {
        name: base.replace('.tgz', '.txz'),
        browser_download_url: 'https://example.org/base.txz'
      }
      requestMock.mockResolvedValue({
        data: { ...release, assets: [txz, ...assets] }
      })
      whichMock.mockResolvedValue('')
      await downloadRelease({ ...options, compression: 'xz' })
      expect(extractTarMock.mock.calls[0][0]).toEndWith('.tgz')
      requestMock.mockResolvedValue({ data: { ...release, assets: [txz] } })
      await expect(
        downloadRelease({ ...options, components: [], compression: 'xz' })
      ).rejects.toThrow('requires xz')
    }
  )

  it('checks the signed repository, tag, predicate and unique digests', async () => {
    expect(releaseDigests(signed(), tag).size).toBe(2)
    expect(() => releaseDigests(signed(), 'v1.6.3')).toThrow('Unexpected')
    expect(() =>
      releaseDigests(
        signed({ ...statement, predicate: { tag, repository: 'other/repo' } }),
        tag
      )
    ).toThrow('Unexpected')
    expect(() =>
      releaseDigests(signed({ ...statement, predicateType: 'other' }), tag)
    ).toThrow('Unexpected')
    expect(() =>
      releaseDigests(
        signed({
          ...statement,
          subject: [...statement.subject, ...statement.subject]
        }),
        tag
      )
    ).toThrow('ambiguous')
    await expect(verifyRelease('--help')).rejects.toThrow('Invalid release tag')
  })

  it('selects the right channel without treating a nightly as a preview', async () => {
    requestMock.mockResolvedValue({
      data: [
        { tag_name: '1.7.0+20261213', prerelease: true },
        { tag_name: 'v1.7.0-rc.1', prerelease: true },
        release
      ]
    })
    expect((await resolveLatestVersion('test', 'nightly')).tag_name).toBe(
      '1.7.0+20261213'
    )
    expect((await resolveLatestVersion('test', 'preview')).tag_name).toBe(
      'v1.7.0-rc.1'
    )
  })

  it('checks both files before applying the Python overlay and reuses a complete cached install', async () => {
    const first = await downloadRelease(options)
    expect(first.verified).toBe(true)
    expect(first.cached).toBe(false)
    expect(
      extractTarMock.mock.calls.map(([file]) => file.split('/').pop())
    ).toEqual([base, python])
    expect(
      cachedRelease({ ...options, components: [] }, tag, true)
    ).toBeUndefined()
    expect(
      cachedRelease({ ...options, channel: 'preview' }, tag, true)
    ).toBeUndefined()
    expect(
      cachedRelease({ ...options, arch: 'aarch64' }, tag, true)
    ).toBeUndefined()
    expect(
      cachedRelease({ ...options, no_cache: true }, tag, true)
    ).toBeUndefined()
    expect(
      cachedRelease({ ...options, force: true }, tag, true)
    ).toBeUndefined()
    expect(cachedRelease(options, tag, false)).toBeUndefined()
    requestMock.mockClear()
    downloadToolMock.mockClear()
    const next = await downloadRelease(options)
    expect(next.cached).toBe(true)
    expect(next.elidePath).toBe(first.elidePath)
    expect(requestMock).not.toHaveBeenCalled()
    expect(downloadToolMock).not.toHaveBeenCalled()
  })

  it('rejects a modified overlay before any extraction and leaves no cache hit', async () => {
    downloadToolMock.mockImplementation(async (_url: string, file: string) => {
      await writeFile(file, base)
      return file
    })
    await expect(
      downloadRelease({ ...options, verify: 'auto' })
    ).rejects.toThrow('does not match')
    expect(extractTarMock).not.toHaveBeenCalled()
    expect(cachedRelease(options, tag, true)).toBeUndefined()
  })

  it('does not downgrade if gh verification fails', async () => {
    await writeFile(join(root, 'gh'), '#!/bin/sh\nexit 1\n')
    await expect(
      downloadRelease({ ...options, verify: 'auto' })
    ).rejects.toThrow('Cannot verify')
    expect(extractTarMock).not.toHaveBeenCalled()
  })

  it('rejects missing components before downloading and maps Windows zip files', async () => {
    requestMock.mockResolvedValue({
      data: { ...release, assets: assets.slice(0, 1) }
    })
    await expect(downloadRelease(options)).rejects.toThrow('No python archive')
    expect(downloadToolMock).not.toHaveBeenCalled()
    const zip = {
      name: 'elide.windows-amd64.zip',
      url: 'https://example.org/windows'
    }
    expect(
      selectArchives(
        { ...options, os: 'windows', components: [] },
        { tag_name: tag, assets: [zip], userProvided: true }
      )
    ).toEqual([zip])
  })

  it('rejects an overlay for another runtime before caching', async () => {
    extractTarMock.mockImplementation(async (_file: string, dir: string) => {
      await mkdir(join(dir, 'conf/components'), { recursive: true })
      await mkdir(join(dir, 'bin'), { recursive: true })
      await writeFile(join(dir, 'bin/elide'), 'runtime')
      await writeFile(
        join(dir, 'conf/components/python'),
        'version=1.6.3\nplatform=linux-amd64'
      )
      return dir
    })
    await expect(downloadRelease(options)).rejects.toThrow('Mismatched')
    expect(cachedRelease(options, tag, true)).toBeUndefined()
  })

  it('publishes concurrent installs atomically, then reuses the same cache for latest', async () => {
    const [one, two] = await Promise.all([
      downloadRelease(options),
      downloadRelease(options)
    ])
    expect(one.elidePath).toBe(two.elidePath)
    expect([one.cached, two.cached].sort()).toEqual([false, true])
    const latest = await downloadRelease({ ...options, version: 'latest' })
    expect(latest.cached).toBe(true)
    expect(latest.elidePath).toBe(one.elidePath)
  })

  it('keeps an explicit installation separate and refuses to mix files', async () => {
    const install_path = join(root, 'explicit')
    const result = await downloadRelease({ ...options, install_path })
    expect(result.elideHome).toBe(install_path)
    expect(cachedRelease(options, tag, true)).toBeUndefined()
    await expect(downloadRelease({ ...options, install_path })).rejects.toThrow(
      'empty directory'
    )
  })

  it('fails on a missing binary even if extraction reported success', async () => {
    extractTarMock.mockResolvedValue('/empty')
    await expect(downloadRelease(options)).rejects.toThrow('binary missing')
    expect(cachedRelease(options, tag, true)).toBeUndefined()
  })

  it('does not accept an unrelated tag or use a custom URL for verification', async () => {
    requestMock.mockResolvedValue({ data: { ...release, tag_name: 'v1.6.3' } })
    await expect(downloadRelease(options)).rejects.toThrow(
      'different release tag'
    )
    await expect(
      downloadRelease({ ...options, custom_url: 'https://example.org/other' })
    ).rejects.toThrow('Custom URLs')
    expect(downloadToolMock).not.toHaveBeenCalled()
  })

  it('does not treat rate limits as missing attestations', async () => {
    requestMock.mockRejectedValue(new Error('rate limit'))
    await expect(
      withInstantRetryDelay(() => downloadRelease(options))
    ).rejects.toThrow('rate limit')
    expect(downloadToolMock).not.toHaveBeenCalled()
  })

  it('does not silently select a stable build for an empty nightly channel', async () => {
    requestMock.mockResolvedValue({
      data: [{ ...release, draft: true }, release]
    })
    await expect(
      withInstantRetryDelay(() => resolveLatestVersion('test', 'nightly'))
    ).rejects.toThrow('No recent nightly')
  })
})

// Public, signed Sigstore bundle for github.com/elide-dev/elide/releases/tag/v1.6.4.
// Keep the original signature and timestamp so these tests exercise real cryptography.
import { Verifier } from '@sigstore/verify'
import releaseBundle from './fixtures/elide-v1.6.4.json'

describe('GitHub API verification and CLI compatibility', () => {
  const tag = 'v1.6.4'
  const sha = '6d9a79f3b56d2415b142745dadd0666ef2bf3f1d'
  const originalPath = process.env.PATH
  const originalFetch = globalThis.fetch
  let bundle: typeof releaseBundle
  let ref: string
  let copies: number
  const api = jest.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe('error')
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test' })
    const repo = 'https://api.github.com/repos/elide-dev/elide/'
    if (url === repo + 'git/ref/tags%2F' + tag) {
      return Response.json({ ref: 'refs/tags/' + tag, object: { sha: ref } })
    }
    expect(url).toBe(
      repo + 'attestations/sha1:' + ref + '?per_page=100&predicate_type=release'
    )
    return Response.json({
      attestations: Array(copies).fill({
        initiator: 'github',
        repository_id: 506113888,
        bundle
      })
    })
  })
  beforeEach(() => {
    bundle = structuredClone(releaseBundle)
    ref = sha
    copies = 1
    process.env.PATH = '/nonexistent'
    api.mockClear()
    globalThis.fetch = api as unknown as typeof fetch
  })
  afterEach(() => {
    process.env.PATH = originalPath
    globalThis.fetch = originalFetch
  })

  async function runnerCli(script: string) {
    const dir = await mkdtemp(join(tmpdir(), 'setup-elide-cli-'))
    process.env.PATH = dir
    await writeFile(join(dir, 'gh'), '#!/bin/sh\n' + script + '\n', {
      mode: 0o755
    })
    return dir
  }
  for (const reason of [
    'unknown flag: --format',
    'unknown command "verify" for "gh release"'
  ]) {
    it('verifies via Sigstore when gh reports ' + reason, async () => {
      const dir = await runnerCli(`echo '${reason}' >&2; exit 1`)
      try {
        const digests = await verifyRelease(tag, 'test')
        expect(digests.has('elide.linux-amd64.tgz')).toBe(true)
        expect(api).toHaveBeenCalledTimes(2)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
  it('uses the API directly when requested even with gh installed', async () => {
    const dir = await runnerCli('exit 42')
    try {
      expect((await verifyRelease(tag, 'test', 'api')).size).toBeGreaterThan(0)
      expect(api).toHaveBeenCalledTimes(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  for (const [reason, hint] of [
    ['HTTP 403', 'denied access'],
    ['dial tcp', 'network access'],
    ['invalid signature', 'gh release verify failed'],
    ['invalid signature\nunknown flag: --format\n', 'gh release verify failed']
  ]) {
    it('keeps ' + reason + ' fatal and omits signed URLs', async () => {
      const dir = await runnerCli(
        `echo '${reason}: https://example.org/?sig=redact-me' >&2; exit 1`
      )
      try {
        const error = await verifyRelease(tag, 'test').catch(e => e)
        expect(error.message).toContain(hint)
        expect(error.message).not.toContain('redact-me')
        expect(api).not.toHaveBeenCalled()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
  it('rejects malformed JSON without leaking CLI output', async () => {
    const dir = await runnerCli('echo "redact-me"')
    try {
      await expect(verifyRelease(tag, 'test')).rejects.toThrow(
        /^Invalid JSON from gh release verify$/
      )
      expect(api).not.toHaveBeenCalled()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('does not fall back on invalid output from a successful CLI', async () => {
    const dir = await runnerCli('echo "{}"')
    try {
      await expect(verifyRelease(tag, 'test')).rejects.toThrow(
        'Unexpected release attestation'
      )
      expect(api).not.toHaveBeenCalled()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('authenticates a real release and returns its signed asset digests', async () => {
    const result = await verifyRelease(tag, 'test')
    expect(api).toHaveBeenCalledTimes(2)
    expect(result.get('elide.linux-amd64.tgz')).toBe(
      'daaf0e1db5b18ba0bfbb8193bbb2c2cb0f730a944e63fc19161fcf440d4339a1'
    )
    expect(result.has('elide.python.linux-amd64.tgz')).toBe(true)
  })
  it('requires the exact GitHub release signer identity', async () => {
    const verify = spyOn(Verifier.prototype, 'verify')
    try {
      verify.mockReturnValueOnce({
        identity: {
          subjectAlternativeName:
            'https://dotcom.releases.github.com.example.org'
        }
      } as ReturnType<Verifier['verify']>)
      await expect(verifyRelease(tag, 'test')).rejects.toThrow(
        'Unexpected GitHub release signer'
      )
    } finally {
      verify.mockRestore()
    }
  })
  it('rejects an unexpected envelope type', async () => {
    bundle.dsseEnvelope.payloadType = 'text/plain'
    await expect(verifyRelease(tag, 'test')).rejects.toThrow(
      'Unexpected GitHub release bundle'
    )
  })
  it('rejects a malformed ref before requesting any bundle', async () => {
    ref = 'invalid'
    await expect(verifyRelease(tag, 'test')).rejects.toThrow(
      'Invalid GitHub release ref'
    )
    expect(api).toHaveBeenCalledTimes(1)
  })
  it('ignores attestations created by other initiators', async () => {
    api
      .mockResolvedValueOnce(
        Response.json({ ref: 'refs/tags/' + tag, object: { sha } })
      )
      .mockResolvedValueOnce(
        Response.json({
          attestations: [
            { initiator: 'user', repository_id: 506113888, bundle }
          ]
        })
      )
    await expect(verifyRelease(tag, 'test')).rejects.toThrow(
      'No signed GitHub release'
    )
  })
  it('rejects a changed signed payload', async () => {
    const env = bundle.dsseEnvelope
    const payload = Buffer.from(env.payload, 'base64').toString()
    env.payload = Buffer.from(
      payload.replace('linux-amd64', 'linux-other')
    ).toString('base64')
    await expect(verifyRelease(tag, 'test')).rejects.toThrow()
  })
  it('rejects a missing timestamp', async () => {
    bundle.verificationMaterial.timestampVerificationData.rfc3161Timestamps = []
    await expect(verifyRelease(tag, 'test')).rejects.toThrow()
  })
  it('rejects a corrupted signature', async () => {
    bundle.dsseEnvelope.signatures[0].sig = 'AAAA'
    await expect(verifyRelease(tag, 'test')).rejects.toThrow()
  })
  it('rejects a substituted certificate', async () => {
    bundle.verificationMaterial.certificate.rawBytes = 'AAAA'
    await expect(verifyRelease(tag, 'test')).rejects.toThrow()
  })
  it('rejects a signed release replayed for a different ref', async () => {
    ref = 'a'.repeat(40)
    await expect(verifyRelease(tag, 'test')).rejects.toThrow(
      'signed release ref'
    )
  })
  it('rejects duplicate release claims', async () => {
    copies = 2
    await expect(verifyRelease(tag, 'test')).rejects.toThrow('ambiguous')
  })
  it('rejects an empty list of attestations', async () => {
    copies = 0
    await expect(verifyRelease(tag, 'test')).rejects.toThrow(
      'No signed GitHub release'
    )
  })
  it('fails closed on an API error', async () => {
    api.mockResolvedValueOnce(new Response('', { status: 403 }))
    await expect(verifyRelease(tag, 'test')).rejects.toThrow('HTTP 403')
  })
})
