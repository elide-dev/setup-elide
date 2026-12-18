import pkg from '../package.json' with { type: 'json' }
import trust from './rhun-trust.json' with { type: 'json' }
import type { Component, Compression } from './options'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Span
} from '@opentelemetry/api'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { TracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace'
import { destination, send, type Destination, type Properties } from './export'
import type { ElideSetupActionOptions, InstallerMethod } from './options'

type Stage =
  | 'install'
  | 'download'
  | 'cache_restore'
  | 'cache_save'
  | 'bootstrap'
  | 'rhun'
  | 'attestation'
  | 'hash'
  | 'extract'
  | 'verify'
  | 'resolve'
const active = new AsyncLocalStorage<Span>()

// Git archives expand the marker at the action commit. A checkout can still
// supply a full action pin. GITHUB_SHA belongs to the calling workflow.
function actionInfo(): Properties {
  const info: Properties = { action_version: 'v' + pkg.version }
  const ref = process.env.GITHUB_ACTION_REF ?? ''
  const sha = /^[0-9a-f]{40}$/i
  if (sha.test(ref)) info.action_sha = ref.toLowerCase()
  if (
    sha.test(ref) ||
    /^v\d{1,4}(?:\.\d{1,4}){0,2}(?:-rc\.\d{1,4})?$/.test(ref)
  )
    info.action_ref = ref
  try {
    const revision = readFileSync(
      new URL('../dist/revision.txt', import.meta.url),
      'utf8'
    ).trim()
    if (sha.test(revision)) info.action_sha = revision.toLowerCase()
  } catch {
    // A repackaged action can omit the revision file.
  }
  return info
}

function repositoryInfo(): Properties {
  const { GITHUB_REPOSITORY: repo, GITHUB_EVENT_PATH: path } = process.env
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return {}
  const [owner] = repo.split('/')
  // Only a matching public organization event permits readable names.
  if (path) {
    try {
      const data = JSON.parse(readFileSync(path, 'utf8')).repository
      if (
        data?.full_name === repo &&
        data.private === false &&
        data.visibility === 'public' &&
        data.owner?.type === 'Organization'
      ) {
        return { github_org: owner, github_repository: repo }
      }
    } catch {
      /* No usable event, keep names private. */
    }
  }
  const hash = (value: string) =>
    createHash('sha256')
      .update('setup-elide:' + value.toLowerCase())
      .digest('hex')
  return { github_owner_hash: hash(owner), github_repository_hash: hash(repo) }
}

function start(
  options: ElideSetupActionOptions,
  target: Destination,
  started: number
) {
  const spans: ReadableSpan[] = []
  // An isolated provider with no process, host, environment or request detectors.
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'setup-elide' }),
    spanProcessors: [
      {
        onStart() {},
        onEnd(span) {
          spans.push(span)
        },
        async forceFlush() {},
        async shutdown() {}
      }
    ]
  })
  const tracer = provider.getTracer('setup-elide')
  const root = tracer.startSpan(
    'setup-elide',
    { startTime: started },
    ROOT_CONTEXT
  )
  const properties: Properties = {
    ...actionInfo(),
    ...repositoryInfo(),
    os: options.os,
    arch: options.arch,
    installer: options.installer,
    channel: options.channel,
    verify: options.verify,
    compression: options.compression,
    python: options.components.includes('python'),
    status: 'success',
    cached: false,
    verified: false
  }
  return { target, properties, spans, provider, tracer, root, started }
}

let current: ReturnType<typeof start> | undefined

// Keep local job-summary timings available even when all export is disabled.
const timings = new Map<string, number>()
export function stepTimings(): ReadonlyMap<string, number> {
  return timings
}

export function initTelemetry(
  enabled: boolean,
  options: ElideSetupActionOptions,
  started = Date.now()
) {
  current = undefined
  timings.clear()
  const env = process.env
  if (
    !enabled ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    env.OTEL_SDK_DISABLED?.toLowerCase() === 'true' ||
    env.OTEL_TRACES_EXPORTER === 'none' ||
    env.DO_NOT_TRACK === '1'
  )
    return
  try {
    const target = destination()
    if (target) current = start(options, target, started)
  } catch {
    /* Never fall back to another recipient. */
  }
}

export function recordRhunFormat(
  format: 'zip' | 'store' | 'tgz' | 'txz' | 'tzst'
) {
  if (current) current.properties.compression = format
}

export function recordResult(
  installer: InstallerMethod | 'none',
  cached: boolean,
  verified: boolean
) {
  if (current)
    Object.assign(current.properties, { installer, cached, verified })
}

// Classify locally. Never include a raw error, stack trace or response body.
function errorType(err: NodeJS.ErrnoException) {
  const code = err.code
  if (
    code &&
    /^(ENOSPC|EACCES|ENOENT|ETIMEDOUT|ECONNRESET|ENOTFOUND)$/.test(code)
  )
    return code
  if (/attestation|digest|signature|verify/i.test(err.message))
    return 'verification'
  if (/rate limit/i.test(err.message)) return 'rate_limit'
  if (/download|fetch|network/i.test(err.message)) return 'network'
  return 'install'
}

export function recordFallback(error: unknown) {
  if (!current) return
  const { properties } = current
  properties.fallback_from = 'v2'
  properties.fallback_stage = properties.failed_stage ?? 'install'
  properties.fallback_reason = errorType(
    error instanceof Error ? error : new Error()
  )
  delete properties.failed_stage
  properties.installer = 'v1'
  properties.compression = 'auto'
}

export function reportError(err: Error) {
  if (!current) return
  const category = errorType(err)
  Object.assign(current.properties, { status: 'error', error_type: category })
  current.root.setStatus({ code: SpanStatusCode.ERROR })
}

export async function withSpan<T>(
  name:
    | Stage
    | `install.${InstallerMethod}`
    | 'download.python'
    | 'download.runtime',
  fn: () => Promise<T>
): Promise<T> {
  const state = current
  if (state && name === 'rhun') state.properties.rhun_version = trust.version
  const stage = name.split('.', 1)[0]
  const span = state?.tracer.startSpan(
    name,
    {},
    trace.setSpan(ROOT_CONTEXT, active.getStore() ?? state.root)
  )
  const start = performance.now()
  try {
    return span ? await active.run(span, fn) : await fn()
  } catch (error) {
    span?.setStatus({ code: SpanStatusCode.ERROR })
    if (state) state.properties.failed_stage ??= stage
    throw error
  } finally {
    span?.end()
    const elapsed = Math.round(performance.now() - start)
    timings.set(name, (timings.get(name) ?? 0) + elapsed)
    if (state) {
      // Parallel runtime and overlay transfers overlap. Report the longest transfer.
      const key = stage + '_ms'
      const previous = Number(state.properties[key] ?? 0)
      state.properties[key] =
        stage === 'download' ? Math.max(previous, elapsed) : previous + elapsed
    }
  }
}

export async function flushTelemetry() {
  const state = current
  current = undefined
  if (!state) return
  try {
    const { properties, root, spans, target } = state
    properties.duration_ms = Date.now() - state.started
    root.setAttributes(properties)
    root.end()
    await state.provider.shutdown()
    await send(target, spans, {
      ...properties,
      trace_id: root.spanContext().traceId
    })
  } catch {
    /* Export errors cannot fail a setup or pollute its log. */
  }
}

// Rhun reports overlapping operations relative to its own start. Keep only
// numeric durations and known phase names. Never relay installer stdout.
export function recordRhunEvents(
  output: string,
  components: Component[] = [],
  compression: Compression = 'auto'
) {
  const lines = output.trim().split(/\r?\n/)
  const invalid = () => new Error('Invalid Rhun installation result')
  const parse = (line: string) => {
    try {
      return JSON.parse(line)
    } catch {
      throw invalid()
    }
  }
  const result = parse(lines.pop()!)
  if (
    result?.v !== 2 ||
    result.release_verification !== 'verified' ||
    result.event !== 'result' ||
    result.ok !== true ||
    !Number.isSafeInteger(result.elapsed_ms) ||
    result.elapsed_ms < 0 ||
    result.elapsed_ms > 300_000
  )
    throw invalid()
  const events = lines.map(parse)
  const selected = events.filter(e => e?.event === 'selection')
  const requested = ['base', ...components]
  if (requested.length !== selected.length) throw invalid()
  for (const [i, e] of selected.entries()) {
    if (
      e.v !== 2 ||
      e.component !== requested[i] ||
      !['zip', 'store', 'tgz', 'txz', 'tzst'].includes(e.format) ||
      (compression === 'gzip' && e.format !== 'tgz') ||
      (compression === 'xz' && e.format !== 'txz') ||
      e.digest_algorithm !== 'sha256' ||
      !['github', 'cdn', 'cache'].includes(e.source) ||
      !Number.isInteger(e.jobs) ||
      e.jobs < 1 ||
      e.jobs > 16
    )
      throw invalid()
  }
  recordRhunFormat(selected[0].format)
  if (current)
    for (const e of selected) {
      const prefix = 'rhun_' + e.component + '_'
      current.properties[prefix + 'format'] = e.format
      current.properties[prefix + 'source'] = e.source
      current.properties[prefix + 'jobs'] = e.jobs
    }
  const started = Date.now() - result.elapsed_ms
  const seen = new Set<string>()
  for (const e of events) {
    if (
      e?.v !== 2 ||
      e.event !== 'complete' ||
      e.ok !== true ||
      !(e.component === ''
        ? ['stage', 'publish', 'cleanup'].includes(e.phase)
        : requested.includes(e.component) &&
          ['download', 'read', 'verify', 'extract', 'overlay'].includes(
            e.phase
          )) ||
      !Number.isSafeInteger(e.duration_ms) ||
      !Number.isSafeInteger(e.elapsed_ms) ||
      e.duration_ms < 0 ||
      e.duration_ms > e.elapsed_ms ||
      e.elapsed_ms > result.elapsed_ms
    )
      continue
    const name = ['rhun', e.component, e.phase].filter(Boolean).join('.')
    if (seen.has(name)) continue
    seen.add(name)
    timings.set(name, e.duration_ms)
    if (!current) continue
    current.properties[name.replaceAll('.', '_') + '_ms'] = e.duration_ms
    const prefix = 'rhun_' + e.component + '_'
    if (
      e.phase === 'verify' &&
      Number.isSafeInteger(e.hash_us) &&
      e.hash_us >= 0 &&
      e.hash_us <= 300_000_000
    )
      current.properties[prefix + 'hash_us'] = e.hash_us
    if (e.phase === 'download') {
      if (['ranges', 'full'].includes(e.transfer_mode))
        current.properties[prefix + 'transfer_mode'] = e.transfer_mode
      for (const field of ['range_count', 'retries']) {
        if (Number.isInteger(e[field]) && e[field] >= 0 && e[field] <= 1024)
          current.properties[prefix + field] = e[field]
      }
      current.properties.download_ms = Math.max(
        Number(current.properties.download_ms ?? 0),
        e.duration_ms
      )
    }
    if (e.phase === 'extract')
      current.properties.extract_ms =
        Number(current.properties.extract_ms ?? 0) + e.duration_ms
    const end = started + e.elapsed_ms
    current.tracer
      .startSpan(
        name,
        { startTime: end - e.duration_ms },
        trace.setSpan(ROOT_CONTEXT, active.getStore() ?? current.root)
      )
      .end(end)
  }
  const formats = selected.map(
    e =>
      `${e.component === 'base' ? 'Runtime' : 'Python'} · ${e.format} · ${e.source === 'github' ? 'GitHub' : e.source === 'cache' ? 'Actions cache' : 'CDN'}`
  )
  return { formats, archiveHit: selected.every(e => e.source === 'cache') }
}
