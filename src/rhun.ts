import * as core from '@actions/core'
import * as toolCache from '@actions/tool-cache'
import { execFile } from 'node:child_process'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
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
  mode: 'verify' | 'plan' | 'install' | 'events',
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
  await toolCache.downloadTool(installerUrl, installer)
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
  await toolCache.downloadTool(pin.builder, builder)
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

function format(file: string) {
  if (file.endsWith('.zip')) return 'zip'
  if (/\.(?:t?zst|t?zstd)$/.test(file)) return 'tzst'
  throw new Error('Unsupported Rhun archive format')
}
export async function installRhun(
  driver: Driver,
  tag: string,
  platform: string,
  components: Component[],
  files: Archive[],
  home: string
) {
  const paths = [
    resolve(home),
    resolve(files[0].file),
    ...components.flatMap((component, i) => [
      component,
      resolve(files[i + 1].file)
    ])
  ]
  // Bind the signed plan to the exact GitHub assets. No remote package
  // resolution or second download is needed, including for overlays.
  const json = await invoke(driver, 'plan', paths)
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
    plan.format !== format(files[0].file) ||
    plan.sha256 !== files[0].digest ||
    !Array.isArray(plan.components) ||
    plan.components.length !== components.length ||
    components.some((name, i) => {
      const item = plan.components[i]
      return (
        item?.name !== name ||
        item.format !== format(files[i + 1].file) ||
        item.sha256 !== files[i + 1].digest
      )
    })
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
