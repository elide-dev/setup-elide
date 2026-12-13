import * as core from '@actions/core'
import { join, resolve, sep } from 'node:path'
import { mkdtemp, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as io from '@actions/io'
import { elideInfo, obtainVersion } from './command'
import {
  initTelemetry,
  reportError,
  flushTelemetry,
  withSpan,
  recordMetric,
  logEvent
} from './telemetry'

/**
 * Enumerates outputs and maps them to their well-known names.
 */
export enum ActionOutputName {
  PATH = 'path',
  VERSION = 'version',
  CACHED = 'cached',
  INSTALLER = 'installer',
  COMPONENTS = 'components',
  VERIFIED = 'verified'
}

import buildOptions, {
  ElideSetupActionOptions,
  buildOptionsFromInputs,
  validateInstallerForPlatform
} from './options'

import { downloadRelease, ElideRelease } from './releases'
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

async function reportSuccess(
  options: ElideSetupActionOptions,
  installer: string,
  path: string,
  version: string,
  cached: boolean,
  verified: boolean,
  elapsedMs: number
) {
  core.setOutput(ActionOutputName.PATH, path)
  core.setOutput(ActionOutputName.VERSION, version)
  core.setOutput(ActionOutputName.CACHED, String(cached))
  core.setOutput(ActionOutputName.INSTALLER, installer)
  core.setOutput(
    ActionOutputName.COMPONENTS,
    JSON.stringify(options.components)
  )
  core.setOutput(ActionOutputName.VERIFIED, String(verified))

  const elapsed =
    elapsedMs < 1000 ? `${elapsedMs}ms` : `${(elapsedMs / 1000).toFixed(1)}s`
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
      ['Executable', path]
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

    // Init telemetry early so errors during install are captured
    initTelemetry(effectiveOptions.telemetry, effectiveOptions)
    logEvent('setup-elide.start', {
      installer: effectiveOptions.installer,
      version: effectiveOptions.version,
      os: effectiveOptions.os,
      arch: effectiveOptions.arch
    })

    await withSpan('setup-elide', 'setup', async () => {
      // --- Validate platform ---
      const supportErr = notSupported(effectiveOptions)
      if (supportErr) {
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
        (effectiveOptions.installer !== 'archive' ||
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
            logEvent('setup-elide.exit', { status: 'cached' })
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
      const release: ElideRelease = await core.group(
        `📦 Installing Elide via ${installer}`,
        async () =>
          withSpan(`install.${installer}`, 'install', async () => {
            switch (installer) {
              case 'archive':
                return downloadRelease(effectiveOptions)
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
      core.debug(`Release version: '${release.version.tag_name}'`)

      // --- Post-install ---
      const version: string = await core.group(
        '✅ Verifying installation',
        async () =>
          withSpan('verify', 'verify', async () => {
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
              core.warning(
                `Elide version mismatch: expected '${release.version.tag_name}', but got '${ver}'`,
                { title: 'Version Mismatch' }
              )
            }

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
            core.info(`elide --version → ${ver}`)
            return ver
          })
      )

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
        elapsed
      )

      // Record install duration as a metric
      recordMetric('setup_elide.duration_ms', elapsed, 'millisecond', {
        installer,
        os: effectiveOptions.os,
        arch: effectiveOptions.arch,
        cached: cached ? 'true' : 'false'
      })

      logEvent('setup-elide.exit', {
        status: 'success',
        installer,
        version,
        cached: cached ? 'true' : 'false'
      })
    })
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    reportError(error)
    core.setFailed(error.message)
    await writeErrorSummary(error)
  } finally {
    await flushTelemetry()
  }
}
