import * as core from '@actions/core'
import * as toolCache from '@actions/tool-cache'
import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { withArchiveCache } from './archive-cache'
import { nativeHelper } from './native'
import { rhunCommand } from './rhun-command'
import { sha256 } from './attestation'
import { releaseBundle } from './sigstore'
import type { ElideSetupActionOptions } from './options'
import { recordRhunEvents, withSpan } from './telemetry'
import trust from './rhun-trust.json' with { type: 'json' }

const run = promisify(execFile)
const windows = process.platform === 'win32'

// Keep command files, tokens and the runner's telemetry settings out of the
// child. The action owns PATH, the GitHub summary and all telemetry.
type Driver = { work: string; helper?: string; embedded: boolean }

async function invoke(
  { work, helper }: Driver,
  options: string[],
  cache?: string
) {
  const [exe, ...args] = helper
    ? [helper, 'run', work, ...options]
    : rhunCommand(work, options)
  try {
    const { stdout } = await run(
      windows || helper ? exe : '/bin/sh',
      windows || helper ? args : [exe, ...args],
      {
        cwd: work,
        env: {
          HOME: work,
          ...(cache ? { RUNNER_TOOL_CACHE: cache } : {}),
          TMPDIR: work,
          TMP: work,
          TEMP: work,
          ...(windows
            ? { SystemRoot: process.env.SystemRoot, USERPROFILE: work }
            : { PATH: '/usr/bin:/bin' }),
          INSTALLER_TELEMETRY: '0'
        },
        timeout: 300000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      }
    )
    return stdout
  } catch (error) {
    // Do not forward child output as runner commands.
    const { code, signal } = error as {
      code?: number | string
      signal?: string
    }
    const reason =
      signal || (typeof code === 'number' ? `exit ${code}` : 'could not start')
    throw new Error(
      `Rhun installation failed (${reason}). Check the release, runner platform and available disk space.`,
      { cause: error }
    )
  }
}

export async function prepareRhun(dir: string, tag: string) {
  const version = tag.replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version))
    throw new Error('Rhun needs a versioned release')
  // Strict CI always uses direct connections. Preserve the runner's proxy
  // policy by routing these installs to the verified archive fallback.
  if (
    ['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY'].some(
      key => process.env[key]
    )
  )
    throw new Error('Proxy requires the verified archive installer')
  const work = resolve(dir, 'bootstrap')
  await mkdir(work)
  const installerUrl = `https://dl.elide.dev/artifacts/release/${version}/installer/installer.exe`
  const installer = join(work, 'installer.exe')
  const builder = join(work, 'rhun.exe')
  const [image, current] = await Promise.allSettled([
    toolCache.downloadTool(installerUrl, installer),
    toolCache.downloadTool(trust.builder, builder)
  ])
  if (image.status === 'rejected') throw image.reason
  if (current.status === 'rejected') throw current.reason
  if ((await sha256(builder)) !== trust.sha256)
    throw new Error('Rhun builder SHA-256 digest mismatch')
  await writeFile(
    join(work, 'release.gpg'),
    Buffer.from(trust.publicKey, 'base64')
  )
  // Only the pinned builder executes. The signed installer remains data.
  if (!windows) await chmod(builder, 0o700)
  // A sidecar cannot override embedded evidence. This hint affects retrieval
  // only. Both paths require the same verified proof from Rhun.
  const embedded = (await readFile(installer)).includes(
    Buffer.from('\n@github-release-v1 ')
  )
  return { work, embedded, helper: await nativeHelper() }
}

export async function installRhun(
  driver: Driver,
  tag: string,
  options: ElideSetupActionOptions,
  home: string
) {
  const { components, compression, token } = options
  const args = [
    '--install-dir=' + resolve(home),
    '--expect-release=elide-dev/elide@' + tag,
    '--allow-origin=https://dl.elide.dev',
    '--allow-origin=https://github.com',
    '--allow-origin=https://release-assets.githubusercontent.com',
    '--allow-origin=https://api.github.com',
    process.env.RUNNER_ENVIRONMENT === 'github-hosted'
      ? '--mbps=1000'
      : '--mbps=100',
    ...components.map(name => '--with-' + name)
  ]
  if (compression !== 'auto')
    args.push('--installer-format=' + (compression === 'gzip' ? 'tgz' : 'txz'))
  if (!driver.embedded) {
    const proof = await withSpan('attestation', () => releaseBundle(tag, token))
    await writeFile(join(driver.work, 'release.json.bundle'), proof)
    args.push('--release-bundle=release.json.bundle')
  }
  const { formats, archiveHit } = await withArchiveCache(
    options,
    tag,
    driver.work,
    cache =>
      withSpan('rhun', async () =>
        recordRhunEvents(
          await invoke(driver, cache ? [...args, '--tool-cache'] : args, cache),
          components,
          compression
        )
      )
  )
  core.setOutput('archive-cache-hit', String(archiveHit))
  core.info(
    `🔏 Rhun ${trust.version} verified the installer and GitHub release`
  )
  core.info('⬇️  ' + formats.join(' + '))
}
