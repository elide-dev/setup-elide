import * as core from '@actions/core'
import * as toolCache from '@actions/tool-cache'
import { execFile } from 'node:child_process'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { nativeHelper } from './native'
import { rhunCommand } from './rhun-command'
import { sha256 } from './attestation'
import type { Component, Compression } from './options'
import { recordRhunEvents, recordRhunFormat, withSpan } from './telemetry'
import trust from './rhun-trust.json' with { type: 'json' }

const run = promisify(execFile)
const windows = process.platform === 'win32'

// Keep command files, tokens and the runner's telemetry settings out of the
// child. The action owns PATH, the GitHub summary and all telemetry.
type Driver = { work: string; helper?: string; events: boolean }
// Rhun now opens the HTTPS connections. Do not silently bypass a runner's
// proxy, or pass credentials to the child. Authenticated proxies use v1.
function proxyEnvironment() {
  const env: Record<string, string> = {}
  for (const key of ['HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    const value = process.env[key.toLowerCase()] || process.env[key]
    if (!value) continue
    if (key !== 'NO_PROXY') {
      const url = new URL(value)
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
      )
        throw new Error('Proxy requires the verified archive installer')
      env[key] = url.origin
    } else env[key] = value
  }
  return env
}

async function invoke(
  { work, helper }: Driver,
  mode: 'verify' | 'plan' | 'install' | 'events',
  options: string[] = []
) {
  const [exe, ...args] = helper
    ? [helper, mode, work, ...options]
    : rhunCommand(mode, work, options)
  try {
    const { stdout } = await run(
      windows || helper ? exe : '/bin/sh',
      windows || helper ? args : [exe, ...args],
      {
        cwd: work,
        env: {
          ...(mode === 'events' || mode === 'install'
            ? proxyEnvironment()
            : {}),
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

export type RhunFormat = 'zip' | 'tgz' | 'txz' | 'tzst'

type Item = { name: string; format: RhunFormat; digest: string }
type Plan = { driver: Driver; args: string[]; items: Item[] }

// Approve only canonical release endpoints and exact platform/component names.
// Neither a URL nor a digest from this plan alone is a GitHub attestation.
function parsePlan(
  json: string,
  tag: string,
  platform: string,
  components: Component[],
  compression: Compression
) {
  let plan
  try {
    plan = JSON.parse(json)
  } catch {
    throw new Error('Invalid Rhun install plan')
  }
  const mismatch = () =>
    new Error('Rhun signed plan does not match the verified Elide release')
  const version = tag.replace(/^v/, '')
  if (
    plan?.signed !== true ||
    plan.name !== 'Elide' ||
    plan.version !== version ||
    `${plan.os}-${plan.arch}` !== platform ||
    plan.add_path !== false ||
    plan.register !== false ||
    plan.telemetry != null ||
    !Number.isInteger(plan.jobs) ||
    plan.jobs < 1 ||
    plan.jobs > 16 ||
    !Array.isArray(plan.components) ||
    plan.components.length !== components.length ||
    components.some((name, i) => plan.components[i]?.name !== name)
  )
    throw mismatch()
  const items = [plan, ...plan.components].map((item, i): Item => {
    const prefix = i ? `elide.${components[i - 1]}.` : 'elide.'
    const name = typeof item.url === 'string' && item.url.split('/').pop()
    if (
      !name ||
      item.archive != null ||
      (item.url !==
        `https://dl.elide.dev/artifacts/release/${version}/${name}` &&
        item.url !==
          `https://github.com/elide-dev/elide/releases/download/${tag}/${name}`) ||
      !name.startsWith(prefix + platform + '.') ||
      typeof item.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(item.sha256)
    )
      throw mismatch()
    const suffix = name.slice(prefix.length + platform.length + 1)
    const format = /^(tzst|tar\.zst|tar\.zstd|tzstd|zst|zstd)$/.test(suffix)
      ? 'tzst'
      : suffix
    if (
      !['zip', 'tgz', 'txz', 'tzst'].includes(format) ||
      item.format !== format ||
      (compression === 'xz' && format !== 'txz') ||
      (compression === 'gzip' && format !== 'tgz')
    )
      throw mismatch()
    return { name, format: item.format, digest: item.sha256 }
  })
  return { items, jobs: plan.jobs as number }
}

// Use the identical selection inputs for both phases. A fixed speed avoids
// a network probe changing component choices between planning and installing.
export async function planRhun(
  dir: string,
  tag: string,
  platform: string,
  components: Component[],
  home: string,
  compression: Compression
): Promise<Plan> {
  const driver = await prepareRhun(dir, tag)
  const args = [
    '--install-dir=' + resolve(home),
    process.env.RUNNER_ENVIRONMENT === 'github-hosted'
      ? '--mbps=1000'
      : '--mbps=100',
    ...(driver.events ? ['--github'] : []),
    ...components.map(name => '--with-' + name)
  ]
  if (compression !== 'auto')
    args.push('--installer-format=' + (compression === 'gzip' ? 'tgz' : 'txz'))
  const json = await invoke(driver, 'plan', args)
  const { items, jobs } = parsePlan(
    json,
    tag,
    platform,
    components,
    compression
  )
  return {
    driver,
    items,
    args: [...args, '--jobs=' + jobs, '--install-digest=' + items[0].digest]
  }
}

export async function installRhun(
  { driver, args, items }: Plan,
  digests: Map<string, string>
) {
  for (const item of items) {
    if (!digests.has(item.name))
      throw new Error(`Missing signed release digest for ${item.name}`)
    if (digests.get(item.name) !== item.digest)
      throw new Error(
        'Rhun signed plan does not match the verified Elide release'
      )
  }
  recordRhunFormat(items[0].format)
  core.info(
    `🔏 GitHub release and Rhun ${driver.events ? '0.8' : '0.7'} installer plan verified`
  )
  core.info(`⬇️  ${items.map(item => item.name).join(' + ')}`)
  await withSpan('rhun', async () => {
    const output = await invoke(
      driver,
      driver.events ? 'events' : 'install',
      args
    )
    if (driver.events) recordRhunEvents(output)
  })
}
