import { withSpan } from './telemetry'
import * as core from '@actions/core'
import * as toolCache from '@actions/tool-cache'
import { which } from '@actions/io'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkDigest, sha256, verifyRelease } from './attestation'
import { installRhun, prepareRhun } from './rhun'
import { downloadAsset } from './download'
import { extractNative } from './native'
import { extractTar } from './extract'
import { defaults, type ElideSetupActionOptions } from './options'
import type {
  ReleaseAsset,
  ElideVersionInfo,
  ElideRelease,
  ReleaseSelection
} from './releases'

type Options = ElideSetupActionOptions

export function platform(options: Options) {
  const os = options.os === 'darwin' ? 'macos' : options.os
  const arch = options.arch === 'aarch64' ? 'arm64' : options.arch
  return `${os}-${arch}`
}

// Direct downloads are only used by v1, including verified recovery.
export function selectArchives(
  options: Options,
  version: ElideVersionInfo
): ReleaseAsset[] {
  const extensions =
    options.os === 'windows'
      ? ['zip']
      : options.compression === 'xz'
        ? ['txz', 'tgz']
        : ['tgz', 'txz']
  return ['', ...options.components].map(component => {
    const prefix = component ? `elide.${component}` : 'elide'
    for (const ext of extensions) {
      const name = `${prefix}.${platform(options)}.${ext}`
      const asset = version.assets?.find(a => a.name === name)
      if (asset) return asset
    }
    throw new Error(
      `No ${component || 'Elide'} archive for ${platform(options)} in ${version.tag_name}`
    )
  })
}

export async function unpack(file: string, dest: string, ext: string) {
  return withSpan('extract', async () => {
    if (ext === 'zip') return toolCache.extractZip(file, dest)
    if (process.platform === 'linux')
      return extractTar(file, dest, ext === 'txz')
    // macOS ships BSD tar with native compression support.
    return toolCache.extractTar(file, dest, [
      ext === 'txz' ? 'xJ' : 'xz',
      '--strip-components=1',
      '--no-same-owner'
    ])
  })
}

function cachePath(options: Options, tag: string, verified: boolean) {
  const root = process.env.RUNNER_TOOL_CACHE
  if (
    !root ||
    options.no_cache ||
    options.force ||
    options.install_path !== defaults.install_path
  )
    return
  const key = [
    tag,
    options.channel,
    platform(options),
    verified,
    ...(options.installer === 'v2' ? ['rhun-strict-ci-v2'] : []),
    ...options.components
  ]
  const digest = createHash('sha256').update(JSON.stringify(key)).digest('hex')
  return join(root, 'setup-elide-v1', digest)
}

// Windows refuses to rename a directory while any file in it is open, as scanners hold freshly
// extracted executables for a moment.
const LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY'])

function locked(err: unknown) {
  return LOCKED.has((err as NodeJS.ErrnoException)?.code ?? '')
}

export async function publishRename(
  from: string,
  to: string,
  delays = process.platform === 'win32' ? [250, 500, 1000, 2000, 4000] : [],
  move: (from: string, to: string) => Promise<void> = rename
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await move(from, to)
    } catch (err) {
      if (!locked(err) || attempt >= delays.length) throw err
      await new Promise(done => setTimeout(done, delays[attempt]))
    }
  }
}

export function installed(
  options: Options,
  version: ElideVersionInfo,
  home: string,
  verified: boolean,
  cached: boolean
): ElideRelease {
  const elideBin = join(home, 'bin')
  return {
    elideHome: home,
    elideBin,
    elidePath: join(elideBin, options.os === 'windows' ? 'elide.exe' : 'elide'),
    version,
    verified,
    cached
  }
}

export function cachedRelease(
  options: Options,
  tag: string,
  verified: boolean
) {
  const home = cachePath(options, tag, verified)
  if (!home) return
  const result = installed(
    options,
    { tag_name: tag, userProvided: options.version !== 'latest' },
    home,
    verified,
    true
  )
  if (!existsSync(result.elidePath)) return
  for (const name of options.components) {
    if (!existsSync(join(home, 'conf', 'components', name))) return
  }
  return result
}

async function downloadArchives(
  version: ElideVersionInfo,
  options: Options,
  verified: boolean,
  dir: string
) {
  const tag = version.tag_name
  const transfer = async (archive: ReleaseAsset) => {
    const step = archive.name.startsWith('elide.python.')
      ? 'download.python'
      : 'download.runtime'
    const dest = join(dir, archive.name)
    if (
      verified &&
      archive.url.startsWith(
        'https://github.com/elide-dev/elide/releases/download/'
      )
    ) {
      try {
        const digest = await withSpan(step, () =>
          downloadAsset(archive.url, dest, archive.size)
        )
        return { file: dest, name: archive.name, digest }
      } catch {
        // Retry interrupted transfers with the toolkit under the same verification policy.
        await rm(dest, { force: true })
      }
    }
    const file = await withSpan(step, () =>
      toolCache.downloadTool(archive.url, dest)
    )
    return {
      file,
      name: archive.name,
      digest: verified ? await withSpan('hash', () => sha256(file)) : undefined
    }
  }
  let archives = selectArchives(options, version)
  if (
    process.platform === 'linux' &&
    archives.some(a => a.name.endsWith('.txz')) &&
    !(await which('xz'))
  ) {
    archives = selectArchives({ ...options, compression: 'gzip' }, version)
    if (archives.some(a => a.name.endsWith('.txz')))
      throw new Error(
        'This release requires xz. Install xz-utils on the runner.'
      )
    core.info('xz is unavailable on this runner. Using gzip instead.')
  }
  core.info(`⬇️  ${archives.map(a => a.name).join(' + ')} · ${tag}`)

  const results = await Promise.allSettled(archives.map(transfer))
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}

async function attestation(
  tag: string,
  options: Options,
  selection: ReleaseSelection
) {
  if (selection.attestation?.tag === tag) return selection.attestation.digests
  const digests = await withSpan('attestation', () =>
    verifyRelease(tag, options.token, options.verifier)
  )
  selection.attestation = { tag, digests }
  return digests
}

export async function installArchives(
  options: Options,
  version: ElideVersionInfo,
  verified: boolean,
  selection: ReleaseSelection = {}
) {
  const tag = version.tag_name
  if (options.installer === 'v2' && !verified)
    throw new Error('Rhun requires verified release archives')
  const cache = cachePath(options, tag, verified)
  const explicit = options.install_path !== defaults.install_path
  const temp = process.env.RUNNER_TEMP || tmpdir()
  const parent = cache ? dirname(cache) : temp
  await mkdir(parent, { recursive: true })
  const work = await mkdtemp(join(parent, 'elide-'))
  const home = explicit ? options.install_path : join(work, 'runtime')
  let keep = false
  try {
    if (explicit && existsSync(home) && (await readdir(home)).length) {
      throw new Error(
        'Set install_path to an empty directory for release archives'
      )
    }

    let native = false
    // Wait for all operations before cleaning up the private work directory.
    // Rhun receives neither credentials nor an unverified download path.
    if (options.installer === 'v2') {
      if (options.os !== defaults.os || options.arch !== defaults.arch)
        throw new Error('Rhun requires the runner platform')
      const driver = await withSpan('bootstrap', () => prepareRhun(work, tag))
      await installRhun(driver, tag, options, home)
      native = !!driver.helper
      await rm(driver.work, { recursive: true, force: true })
    } else {
      const [proof, downloads] = await Promise.allSettled([
        verified ? attestation(tag, options, selection) : undefined,
        downloadArchives(version, options, verified, work)
      ])
      if (proof.status === 'rejected') throw proof.reason
      if (downloads.status === 'rejected') throw downloads.reason
      const files = downloads.value
      if (proof.value) {
        for (const { name, digest } of files)
          checkDigest(proof.value, name, digest ?? '')
        core.info('🔏 GitHub release attestation and SHA-256 digests verified')
      }
      for (const { file, name } of files) {
        if (
          verified &&
          !explicit &&
          file === files[0].file &&
          name.endsWith('.tgz')
        ) {
          native = await withSpan('extract', () => extractNative(file, work))
          if (native) continue
          core.debug('Using system tar for the verified runtime')
        }
        await unpack(file, home, name.split('.').pop()!)
      }
      for (const { file } of files) await rm(file)
    }
    const result = installed(options, version, home, verified, false)
    if (!existsSync(result.elidePath))
      throw new Error('Elide binary missing from archive')
    for (const name of options.components) {
      const marker = await readFile(
        join(home, 'conf', 'components', name),
        'utf8'
      )
      const fields = marker.split(/\r?\n/)
      if (
        !fields.includes(`platform=${platform(options)}`) ||
        !fields.some(
          field =>
            field === `version=${tag}` ||
            field === `version=${tag.replace(/^v/, '').split('+')[0]}`
        )
      ) {
        throw new Error(
          `Mismatched ${name} overlay for ${tag} on ${platform(options)}`
        )
      }
    }
    if (cache) {
      // A same-filesystem rename publishes a complete install without copying gigabytes.
      try {
        await publishRename(home, cache)
        return {
          ...installed(options, version, cache, verified, false),
          native
        }
      } catch (err) {
        // Another job may have published this exact version in the meantime.
        const winner = cachedRelease(options, tag, verified)
        if (winner) return winner
        if (!locked(err)) throw err
        // The cache is an optimization: use the complete install where it is.
        core.warning(
          `Could not publish Elide ${tag} to the tool cache (${(err as NodeJS.ErrnoException).code}); using it from ${home}`
        )
      }
    }
    keep = !explicit
    return { ...result, native }
  } finally {
    if (!keep) await rm(work, { recursive: true, force: true })
  }
}
