import * as core from '@actions/core'
import * as toolCache from '@actions/tool-cache'
import { execFile } from 'node:child_process'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { nativeHelper } from './native'
import { rhunCommand } from './rhun-command'
import { sha256 } from './attestation'
import type { Component } from './options'
import { recordRhunEvents, recordRhunFormat, withSpan } from './telemetry'
import trust from './rhun-trust.json' with { type: 'json' }

const run = promisify(execFile)
const windows = process.platform === 'win32'

// Keep command files, tokens and the runner's telemetry settings out of the
// child. The action owns PATH, the GitHub summary and all telemetry.
type Driver = { work: string; helper?: string; events: boolean }
async function invoke(
  { work, helper }: Driver,
  mode: 'verify' | 'plan' | 'hosted-plan' | 'install' | 'events',
  paths: string[] = []
) {
  const [exe, ...args] = helper
    ? [helper, mode, work, ...paths]
    : rhunCommand(mode, work, paths)
  try {
    const { stdout } = await run(
      windows || helper ? exe : '/bin/sh',
      windows || helper ? args : [exe, ...args],
      {
        cwd: work,
        env: {
          HOME: work,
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
    const phase = {
      verify: 'installer signature verification',
      plan: 'planning',
      'hosted-plan': 'planning',
      events: 'installation',
      install: 'installation'
    }[mode]
    const reason =
      signal || (typeof code === 'number' ? `exit ${code}` : 'could not start')
    throw new Error(
      `Rhun ${phase} failed (${reason}). Check the release, runner platform and available disk space.`,
      { cause: error }
    )
  }
}

// Pin the builder independently of the CDN. Its --verify checks the actual
// executable image and the signed descriptor before any installer code runs.
export async function prepareRhun(dir: string, tag: string) {
  const version = tag.replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version))
    throw new Error('Rhun needs a versioned release')
  const work = resolve(dir, 'bootstrap')
  await mkdir(work)
  const installerUrl = `https://dl.elide.dev/artifacts/release/${version}/installer/installer.exe`
  const installer = join(work, 'installer.exe')
  const builder = join(work, 'rhun.exe')
  // Planning gates archive selection, so overlap both bootstrap transfers.
  const [image, current] = await Promise.allSettled([
    toolCache.downloadTool(installerUrl, installer),
    toolCache.downloadTool(trust.builder, builder)
  ])
  if (image.status === 'rejected') throw image.reason
  // The same Elide tag can be reissued with a new installer. Select only
  // the verifier here. Never retry a rejected signature with another builder.
  const legacy =
    (await sha256(installer, trust.legacy.stageBytes)) ===
    trust.legacy.stageSha256
  const pin = legacy ? trust.legacy : trust
  await writeFile(
    join(work, 'release.gpg'),
    Buffer.from(trust.publicKey, 'base64')
  )
  if (legacy) {
    await rm(builder, { force: true })
    await toolCache.downloadTool(pin.builder, builder)
  } else if (current.status === 'rejected') throw current.reason
  if ((await sha256(builder)) !== pin.sha256)
    throw new Error('Rhun builder SHA-256 digest mismatch')
  // The portable shell launcher resolves itself with command -v. macOS sh
  // requires the execute bit even when invoked as /bin/sh <file>.
  if (!windows) await chmod(builder, 0o700)
  const driver = { work, events: !legacy, helper: await nativeHelper() }
  await invoke(driver, 'verify')
  if (!windows) await chmod(installer, 0o700)
  return driver
}

type Archive = { file: string; digest: string }

export type RhunFormat = 'zip' | 'tgz' | 'txz' | 'tzst'
function format(file: string): RhunFormat {
  if (file.endsWith('.tgz')) return 'tgz'
  if (file.endsWith('.txz')) return 'txz'
  if (file.endsWith('.zip')) return 'zip'
  if (/\.(?:t?zst|t?zstd)$/.test(file)) return 'tzst'
  throw new Error('Unsupported Rhun archive format')
}

function pathsFor(home: string, components: Component[], files: string[]) {
  return [
    resolve(home),
    resolve(files[0]),
    ...components.flatMap((component, i) => [component, resolve(files[i + 1])])
  ]
}

function parsePlan(
  json: string,
  tag: string,
  platform: string,
  components: Component[]
) {
  let plan
  try {
    plan = JSON.parse(json)
  } catch {
    throw new Error('Invalid Rhun install plan')
  }
  if (
    plan?.signed !== true ||
    plan.name !== 'Elide' ||
    plan.version !== tag.replace(/^v/, '') ||
    `${plan.os}-${plan.arch}` !== platform ||
    plan.add_path !== false ||
    plan.register !== false ||
    plan.telemetry != null ||
    !Array.isArray(plan.components) ||
    plan.components.length !== components.length ||
    components.some((name, i) => plan.components[i]?.name !== name)
  )
    throw new Error(
      'Rhun signed plan does not match the verified Elide release'
    )
  return [plan, ...plan.components].map(
    (item): { format: RhunFormat; digest: string } => {
      if (
        !['zip', 'tgz', 'txz', 'tzst'].includes(item.format) ||
        typeof item.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(item.sha256)
      )
        throw new Error(
          'Rhun signed plan does not match the verified Elide release'
        )
      return { format: item.format, digest: item.sha256 }
    }
  )
}

// Rhun treats a recognized filename suffix as a format override. Extensionless
// local paths allow it to rank the signed alternatives without fetching them.
export async function preferredFormats(
  driver: Driver,
  tag: string,
  platform: string,
  components: Component[],
  home: string
) {
  const names = ['base', ...components].map(name => join(driver.work, name))
  // Offline plans assume 100 Mbps. Hosted GitHub release transfers typically
  // exceed that, so supply a 1 Gbps estimate without an extra network probe.
  const mode =
    process.env.RUNNER_ENVIRONMENT === 'github-hosted' ? 'hosted-plan' : 'plan'
  const json = await invoke(driver, mode, pathsFor(home, components, names))
  return parsePlan(json, tag, platform, components).map(item => item.format)
}

export async function installRhun(
  driver: Driver,
  tag: string,
  platform: string,
  components: Component[],
  files: Archive[],
  home: string
) {
  const paths = pathsFor(
    home,
    components,
    files.map(f => f.file)
  )
  // Re-plan with concrete filenames and check every GitHub attested digest.
  // Never fetch a URL from the installer or trust an unbound preference.
  const json = await invoke(driver, 'plan', paths)
  const items = parsePlan(json, tag, platform, components)
  if (
    items.length !== files.length ||
    items.some(
      (item, i) =>
        item.format !== format(files[i].file) || item.digest !== files[i].digest
    )
  )
    throw new Error(
      'Rhun signed plan does not match the verified Elide release'
    )
  recordRhunFormat(format(files[0].file))
  core.info(
    `🧳 Rhun ${driver.events ? '0.8' : '0.7'} installer signature and release plan verified`
  )
  await withSpan('extract', async () => {
    const output = await invoke(
      driver,
      driver.events ? 'events' : 'install',
      paths
    )
    if (driver.events) recordRhunEvents(output)
  })
}
