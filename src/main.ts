import * as core from '@actions/core'
import { dirname, join, resolve, sep } from 'node:path'
import { mkdtemp, symlink, mkdir, rename, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as io from '@actions/io'
import { elideInfo, obtainVersion } from './command'
import {
  initTelemetry,
  reportError,
  flushTelemetry,
  withSpan,
  stepTimings,
  recordResult,
  recordFallback
} from './telemetry'

/**
 * Enumerates outputs and maps them to their well-known names.
 */
export enum ActionOutputName {
  NATIVE = 'native',
  PATH = 'path',
  VERSION = 'version',
  CACHED = 'cached',
  INSTALLER = 'installer',
  COMPONENTS = 'components',
  VERIFIED = 'verified'
}

import buildOptions, {
  defaults,
  ElideSetupActionOptions,
  buildOptionsFromInputs,
  validateInstallerForPlatform
} from './options'

import { downloadRelease, ElideRelease, ReleaseSelection } from './releases'
import { installViaApt } from './install-apt'
import { installViaShell } from './install-shell'
import { installViaMsi } from './install-msi'
import { installViaPkg } from './install-pkg'
import { installViaRpm } from './install-rpm'

/**
 * Returns true if a binary's self-reported version corresponds to the requested
 * tag. An exact match always qualifies; a commit-hash suffix separated by a dot
 * (e.g. "1.4.0+20260707.6f7ffa7" for tag "1.4.0+20260707") also qualifies,
 * because the binary appends ".{commithash}" to the tag it was built from.
 * SemVer build metadata ("+...") never affects precedence, so a binary that
 * only adds it (e.g. "1.6.4+5108113" for tag "1.6.4") matches too.
 */
export function versionMatchesTag(ver: string, tag: string): boolean {
  if (ver === tag || ver.startsWith(tag + '.')) return true
  // A tag that pins its own metadata (e.g. a build date) is compared as-is.
  return !tag.includes('+') && ver.split('+', 1)[0] === tag
}

export function notSupported(options: ElideSetupActionOptions): null | Error {
  const spec = `${options.os}-${options.arch}`
  switch (spec) {
    case 'linux-amd64':
    case 'linux-aarch64':
    case 'darwin-aarch64':
    case 'darwin-amd64':
    case 'windows-amd64':
      return null
    default:
      return new Error(`Platform not supported: ${spec}`)
  }
}

export async function postInstall(bin: string): Promise<void> {
  try {
    await elideInfo(bin)
  } catch (err) {
    core.debug(
      `Post-install info failed; proceeding anyway. Error: ${err instanceof Error ? err.message : err}`
    )
  }
}

export async function resolveExistingBinary(): Promise<string | null> {
  try {
    return await io.which('elide', true)
  } catch {
    return null
  }
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function formatElapsed(ms: number) {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}

function timingRows() {
  const labels = [
    ['resolve', 'Release lookup'],
    ['bootstrap', 'Rhun bootstrap'],
    ['download', 'Download'],
    ['download.runtime', 'Runtime download'],
    ['download.python', 'Python download'],
    ['attestation', 'Attestation'],
    ['hash', 'SHA-256'],
    ['extract', 'Extraction'],
    ['cache_restore', 'Archive cache lookup and restore'],
    ['cache_save', 'Archive cache save'],
    ['rhun', 'Rhun install'],
    ['rhun.base.download', 'Runtime download'],
    ['rhun.python.download', 'Python download'],
    ['rhun.base.read', 'Runtime archive read'],
    ['rhun.base.verify', 'Runtime archive verification'],
    ['rhun.base.extract', 'Runtime unpack'],
    ['rhun.python.read', 'Python archive read'],
    ['rhun.python.verify', 'Python archive verification'],
    ['rhun.python.extract', 'Python unpack'],
    ['rhun.python.overlay', 'Python overlay'],
    ['rhun.stage', 'Stage files'],
    ['rhun.publish', 'Publish install'],
    ['rhun.cleanup', 'Cleanup'],
    ['verify', 'Version check']
  ]
  const times = stepTimings()
  return labels.flatMap(([name, label]) => {
    const ms = times.get(name)
    return ms === undefined ? [] : [[label, formatElapsed(ms)]]
  })
}

async function reportSuccess(
  options: ElideSetupActionOptions,
  installer: string,
  path: string,
  version: string,
  cached: boolean,
  verified: boolean,
  elapsedMs: number,
  native = false
) {
  core.setOutput(ActionOutputName.NATIVE, String(native))
  core.setOutput(ActionOutputName.PATH, path)
  core.setOutput(ActionOutputName.VERSION, version)
  core.setOutput(ActionOutputName.CACHED, String(cached))
  core.setOutput(ActionOutputName.INSTALLER, installer)
  core.setOutput(
    ActionOutputName.COMPONENTS,
    JSON.stringify(options.components)
  )
  core.setOutput(ActionOutputName.VERIFIED, String(verified))

  const elapsed = formatElapsed(elapsedMs)
  const source =
    installer === 'none'
      ? 'Already installed'
      : cached
        ? 'Cache hit'
        : installer
  const label = [
    `⚡ Elide ${version}`,
    ...options.components.map(c => (c === 'python' ? '🐍 Python' : c)),
    source,
    verified && '🔏 Verified',
    elapsed
  ]
    .filter(Boolean)
    .join(' · ')
  core.info(label)
  try {
    const details = [
      ['Channel', options.channel],
      ['Platform', `${options.os}-${options.arch}`],
      ['Installer', installer],
      ['Release attestation', verified ? 'Verified' : 'Not checked'],
      ...(installer === 'v2'
        ? [['Rhun signature', cached ? 'Verified at install' : 'Verified']]
        : []),
      ['Executable', path],
      ...timingRows()
    ]
      .map(
        ([key, value]) =>
          `<tr><th>${key}</th><td><code>${escapeHtml(value)}</code></td></tr>`
      )
      .join('')
    await core.summary
      .addHeading(escapeHtml(label), 3)
      .addDetails('🔍 Installation details', `<table>${details}</table>`)
      .write()
  } catch (err) {
    core.debug(`Summary unavailable: ${err}`)
  }
}

async function writeErrorSummary(error: Error): Promise<void> {
  try {
    await core.summary
      .addHeading('Setup Elide Failed', 2)
      .addCodeBlock(escapeHtml(error.message), 'text')
      .addLink(
        'Report this issue',
        'https://github.com/elide-dev/setup-elide/issues/new'
      )
      .write()
  } catch {
    // ignore
  }
}

// An explicit destination must stay untouched until v2 has passed the
// executable check. Stage alongside it so a failed install can retry cleanly.
async function stageV2(
  options: ElideSetupActionOptions,
  attempt: (
    opts: ElideSetupActionOptions
  ) => Promise<{ release: ElideRelease; version: string }>
) {
  if (options.install_path === defaults.install_path) return attempt(options)
  const target = resolve(options.install_path)
  await mkdir(dirname(target), { recursive: true })
  const staging = await mkdtemp(join(dirname(target), '.setup-elide-'))
  try {
    const entries = await readdir(target).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return []
        throw err
      }
    )
    if (entries.length)
      throw new Error(
        'Set install_path to an empty directory for release archives'
      )
    const source = join(staging, 'runtime')
    const result = await attempt({ ...options, install_path: source })
    await rename(source, target)
    const bin = join(target, 'bin')
    return {
      ...result,
      release: {
        ...result.release,
        elideHome: target,
        elideBin: bin,
        elidePath: join(bin, options.os === 'windows' ? 'elide.exe' : 'elide')
      }
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/**
 * The main function for the action.
 * @returns {Promise<void>} Resolves when the action is complete.
 */
export async function run(
  options?: Partial<ElideSetupActionOptions>
): Promise<void> {
  const startTime = Date.now()

  try {
    // --- Resolve options ---
    const effectiveOptions: ElideSetupActionOptions = await core.group(
      '⚙️ Resolving options',
      async () => {
        const opts = options ? buildOptions(options) : buildOptionsFromInputs()
        core.info(
          `Options: ${opts.version} · ${opts.channel} · ${opts.os}-${opts.arch} · ${opts.installer} · verify=${opts.verify}`
        )
        return opts
      }
    )

    initTelemetry(effectiveOptions.telemetry, effectiveOptions, startTime)
    // --- Validate platform ---
    const supportErr = notSupported(effectiveOptions)
    if (supportErr) {
      reportError(supportErr)
      core.error(supportErr.message, { title: 'Platform Not Supported' })
      core.setFailed(supportErr.message)
      return
    }

    const {
      components,
      verify,
      custom_url,
      version: requested
    } = effectiveOptions
    if (
      (components.length || verify === 'true') &&
      ((effectiveOptions.installer !== 'archive' &&
        effectiveOptions.installer !== 'v1' &&
        effectiveOptions.installer !== 'v2') ||
        custom_url ||
        requested === 'local')
    ) {
      throw new Error(
        'Components and required verification need an official archive install'
      )
    }
    // A PATH binary has no evidence of its components or download provenance.
    if (
      !effectiveOptions.force &&
      (effectiveOptions.installer !== 'v1' || requested === 'local') &&
      !custom_url &&
      !components.length &&
      verify !== 'true' &&
      requested !== 'latest'
    ) {
      const existing: string | null = await resolveExistingBinary()
      // Managed installs must go through channel and component selection.
      if (
        existing &&
        (requested === 'local' ||
          !existing.includes(`${sep}setup-elide-v1${sep}`))
      ) {
        core.debug(
          `Located existing Elide binary at: '${existing}'. Obtaining version...`
        )
        const version = await obtainVersion(existing)

        if (
          versionMatchesTag(version, effectiveOptions.version) ||
          effectiveOptions.version === 'local'
        ) {
          core.notice(`Existing Elide ${version} preserved at ${existing}`, {
            title: 'Already Installed'
          })
          await reportSuccess(
            effectiveOptions,
            'none',
            existing,
            version,
            true,
            false,
            Date.now() - startTime
          )
          recordResult('none', true, false)
          return
        }
      }
    }

    // --- Validate installer for platform ---
    let installer: ElideSetupActionOptions['installer'] = custom_url
      ? 'archive'
      : effectiveOptions.installer
    const validation = validateInstallerForPlatform(
      installer,
      effectiveOptions.os
    )
    if (!validation.valid) {
      core.warning(
        `Installer '${installer}' is not supported on ${effectiveOptions.os}: ${validation.reason}. Falling back to 'archive'.`,
        { title: 'Installer Fallback' }
      )
      installer = 'archive'
    }

    // --- Install ---
    const selection: ReleaseSelection = {}
    const attempt = async (opts: ElideSetupActionOptions) => {
      const release: ElideRelease = await core.group(
        `📦 Installing Elide via ${installer}`,
        async () =>
          withSpan(`install.${installer}`, async () => {
            switch (installer) {
              case 'v1':
              case 'v2':
              case 'archive':
                return downloadRelease(opts, selection)
              case 'shell':
                return installViaShell(effectiveOptions)
              case 'msi':
                return installViaMsi(effectiveOptions)
              case 'pkg':
                return installViaPkg(effectiveOptions)
              case 'apt':
                return installViaApt(effectiveOptions)
              case 'rpm':
                return installViaRpm(effectiveOptions)
            }
          })
      )
      selection.version ??= release.version
      core.debug(`Release version: '${release.version.tag_name}'`)

      // --- Post-install ---
      const version: string = await core.group(
        '✅ Verifying installation',
        async () =>
          withSpan('verify', async () => {
            if (process.env.RUNNER_DEBUG === '1')
              await postInstall(release.elidePath)
            const ver = await obtainVersion(release.elidePath)

            const isNightly = release.version.tag_name.startsWith('nightly-')
            const isSymbolic = release.version.tag_name === 'latest'
            if (
              !isNightly &&
              !isSymbolic &&
              !versionMatchesTag(
                ver,
                release.version.tag_name.replace(/^v(?=\d)/, '')
              )
            ) {
              if (effectiveOptions.installer === 'v2')
                throw new Error(
                  'Installed Elide version does not match the requested release'
                )
              core.warning(
                `Elide version mismatch: expected '${release.version.tag_name}', but got '${ver}'`,
                { title: 'Version Mismatch' }
              )
            }

            core.info(`elide --version → ${ver}`)
            return ver
          })
      )
      return { release, version }
    }

    const install = async () => {
      if (installer !== 'v2') return attempt(effectiveOptions)
      try {
        return await stageV2(effectiveOptions, attempt)
      } catch (err) {
        // Never retry from PATH, the unverified legacy CDN, or a different release.
        installer = 'v1'
        recordFallback(err)
        const tag = selection.version?.tag_name ?? requested
        core.warning(
          `Installer v2 failed${errnoSuffix(err)}. Retrying ${tag} with v1 and required release verification.`,
          { title: 'Elide installer fallback' }
        )
        return attempt({
          ...effectiveOptions,
          installer,
          version: tag,
          verify: 'true'
        })
      }
    }
    const { release, version } = await install()
    if (
      effectiveOptions.export_path === 'elide-only' &&
      process.platform !== 'win32'
    ) {
      // Keep the host compiler and package managers ahead of bundled shims.
      const bin = await mkdtemp(
        join(process.env.RUNNER_TEMP || tmpdir(), 'elide-bin-')
      )
      await symlink(resolve(release.elidePath), join(bin, 'elide'))
      core.addPath(bin)
    } else if (effectiveOptions.export_path) {
      core.addPath(release.elideBin)
    }
    // --- Set outputs ---
    const cached = release.cached ?? false
    const elapsed = Date.now() - startTime
    await reportSuccess(
      effectiveOptions,
      installer,
      release.elidePath,
      version,
      cached,
      !!release.verified,
      elapsed,
      !!release.native
    )

    recordResult(installer, cached, !!release.verified)
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    reportError(error)
    core.setFailed(error.message)
    await writeErrorSummary(error)
  } finally {
    await flushTelemetry()
  }
}

// Only a system error code: messages can carry URLs or tokens.
function errnoSuffix(err: unknown) {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code && /^E[A-Z]+$/.test(code) ? ` (${code})` : ''
}
