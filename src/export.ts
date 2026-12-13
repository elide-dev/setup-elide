import { randomUUID } from 'node:crypto'
import { PostHog } from 'posthog-node'
import {
  JsonTraceSerializer,
  ProtobufTraceSerializer
} from '@opentelemetry/otlp-transformer'
import type { ReadableSpan } from '@opentelemetry/sdk-trace'

// Public ingestion token for Elide (PostHog project 303640), shared with Elide Docs.
const token = 'phc_bhFwE6CnGOJme5O00ehZFvKck1k87Pqgz5E0KI7X4zT'
const host = 'https://w.elide.events'
const timeout = 750

export type Properties = Record<string, string | boolean | number>

export function destination() {
  const env = process.env
  const specific = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT
  if (specific === undefined && base === undefined) {
    // Never forward user headers or credentials to the default destination.
    if (Object.keys(env).some(key => key.startsWith('OTEL_EXPORTER_OTLP_')))
      return
    return {
      posthog: true,
      url: host + '/i/v1/traces',
      headers: new Headers({ authorization: 'Bearer ' + token }),
      timeout,
      json: false
    }
  }
  // Invalid overrides disable export, including the PostHog event.
  const url = new URL(specific ?? base!)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    return
  if (specific === undefined)
    url.pathname = url.pathname.replace(/\/?$/, '/v1/traces')
  const protocol =
    env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ??
    env.OTEL_EXPORTER_OTLP_PROTOCOL ??
    'http/protobuf'
  if (!['http/protobuf', 'http/json'].includes(protocol)) return
  const headers = new Headers()
  const rawHeaders =
    env.OTEL_EXPORTER_OTLP_TRACES_HEADERS ?? env.OTEL_EXPORTER_OTLP_HEADERS
  if (rawHeaders) {
    for (const pair of rawHeaders.split(',')) {
      const split = pair.indexOf('=')
      if (split < 1) return
      headers.set(
        pair.slice(0, split).trim(),
        decodeURIComponent(pair.slice(split + 1).trim())
      )
    }
  }
  const ms = Number(
    env.OTEL_EXPORTER_OTLP_TRACES_TIMEOUT ??
      env.OTEL_EXPORTER_OTLP_TIMEOUT ??
      timeout
  )
  if (!Number.isFinite(ms) || ms < 1) return
  return {
    posthog: false,
    url: url.href,
    headers,
    timeout: Math.min(Math.floor(ms), 2000),
    json: protocol === 'http/json'
  }
}

export type Destination = NonNullable<ReturnType<typeof destination>>

async function capture(properties: Properties, signal: AbortSignal) {
  const client = new PostHog(token, {
    host,
    disableGeoip: true,
    enableExceptionAutocapture: false,
    disableRemoteFeatureFlags: true,
    fetchRetryCount: 0,
    requestTimeout: timeout,
    captureCompression: 'none',
    fetch: (url, options) =>
      fetch(url, { ...options, redirect: 'error', signal })
  })
  // Lost telemetry must not add SDK diagnostics to the install log.
  client.on('error', () => {})
  try {
    await client.captureImmediate({
      distinctId: randomUUID(),
      event: 'setup-elide.install',
      options: { process_person_profile: false },
      properties
    })
  } finally {
    await client.shutdown(timeout)
  }
}

export async function send(
  target: Destination,
  spans: ReadableSpan[],
  properties: Properties
) {
  const signal = AbortSignal.timeout(target.timeout)
  const serializer = target.json ? JsonTraceSerializer : ProtobufTraceSerializer
  const bytes = serializer.serializeRequest(spans)
  if (!bytes) return
  target.headers.set(
    'content-type',
    target.json ? 'application/json' : 'application/x-protobuf'
  )
  await Promise.allSettled([
    fetch(target.url, {
      method: 'POST',
      headers: target.headers,
      body: Buffer.from(bytes),
      signal,
      redirect: 'error'
    }).then(response => response.body?.cancel()),
    target.posthog && capture(properties, signal)
  ])
}
