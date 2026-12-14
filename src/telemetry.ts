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
  | 'bootstrap'
  | 'attestation'
  | 'hash'
  | 'extract'
  | 'verify'
  | 'resolve'
const active = new AsyncLocalStorage<Span>()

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
    ...repositoryInfo(),
    os: options.os,
    arch: options.arch,
    installer: options.installer,
    channel: options.channel,
    verify: options.verify,
    compression: options.installer === 'v2' ? 'zip' : options.compression,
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
