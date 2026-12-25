import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import pkg from '../package.json' with { type: 'json' }
import buildOptions from '../src/options'
import {
  initTelemetry,
  withSpan,
  stepTimings,
  recordResult,
  recordRhunEvents,
  recordRhunFormat,
  recordFallback,
  reportError,
  flushTelemetry
} from '../src/telemetry'

const original = { ...process.env }
const originalFetch = globalThis.fetch
const calls: { url: string; headers: Headers; body: Buffer }[] = []
const opts = buildOptions({
  version: 'private-version',
  components: ['python'],
  token: 'secret-token',
  custom_url: 'https://secret.local/archive'
})
const prefix = 'OTEL_EXPORTER_OTLP_'
let dir: string
function reset() {
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith('OTEL_') ||
      [
        'GITHUB_EVENT_PATH',
        'GITHUB_ACTION_REF',
        'GITHUB_SHA',
        'DO_NOT_TRACK',
        'RUNNER_ENVIRONMENT',
        'GITHUB_ACTIONS',
        'GITHUB_REPOSITORY'
      ].includes(key)
    )
      delete process.env[key]
  }
}
beforeEach(() => {
  reset()
  dir = mkdtempSync(join(tmpdir(), 'setup-elide-telemetry-'))
  Object.assign(process.env, {
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_REPOSITORY: 'private-owner/private-repo',
    GITHUB_EVENT_PATH: join(dir, 'event.json'),
    OTEL_RESOURCE_ATTRIBUTES: 'private.attribute=secret-token'
  })
  calls.length = 0
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      headers: new Headers(init.headers),
      body: Buffer.from(init.body as Uint8Array)
    })
    return Response.json({ results: {} })
  }) as typeof fetch
})
afterEach(async () => {
  await flushTelemetry()
  globalThis.fetch = originalFetch
  reset()
  Object.assign(process.env, original)
  rmSync(dir, { recursive: true, force: true })
})

function posthogEvent() {
  const capture = calls.find(c => c.url.endsWith('/i/v1/analytics/events'))!
  return JSON.parse(capture.body.toString()).batch[0]
}

describe('runner policy', () => {
  for (const runner of ['self-hosted', 'unknown', '']) {
    it(
      'stays silent on ' +
        (runner || 'unidentified runners') +
        ' with and without an endpoint',
      async () => {
        process.env.RUNNER_ENVIRONMENT = runner
        for (const custom of [false, true]) {
          if (custom)
            process.env.OTEL_EXPORTER_OTLP_ENDPOINT =
              'https://collector.example'
          initTelemetry(true, opts)
          expect(await withSpan('install.archive', async () => 42)).toBe(42)
          recordResult('archive', false, true)
          reportError(new Error('boom'))
          await flushTelemetry()
        }
        expect(calls).toHaveLength(0)
      }
    )
  }
  it('keeps local timings per run when telemetry is off', async () => {
    initTelemetry(false, opts)
    await withSpan('bootstrap', async () => 1)
    expect(stepTimings().get('bootstrap')).toBeNumber()
    initTelemetry(false, opts)
    expect(stepTimings().size).toBe(0)
    expect(calls).toHaveLength(0)
  })
  it('respects opt-outs before initializing either exporter', async () => {
    initTelemetry(false, opts)
    await flushTelemetry()
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://collector.example'
    initTelemetry(false, opts)
    await flushTelemetry()
    process.env.OTEL_SDK_DISABLED = 'true'
    initTelemetry(true, opts)
    await flushTelemetry()
    delete process.env.OTEL_SDK_DISABLED
    process.env.DO_NOT_TRACK = '1'
    initTelemetry(true, opts)
    await flushTelemetry()
    expect(calls).toHaveLength(0)
  })
})

describe('PostHog and OpenTelemetry', () => {
  it('identifies a pinned action on both exports, even on failure', async () => {
    const pin = 'a1'.repeat(20)
    process.env.GITHUB_ACTION_REF = pin
    process.env.GITHUB_SHA = 'b2'.repeat(20)
    initTelemetry(true, opts)
    reportError(new Error('download failed'))
    await flushTelemetry()
    expect(posthogEvent().properties).toMatchObject({
      action_version: `v${pkg.version}`,
      action_ref: pin,
      action_sha: pin
    })
    for (const { body } of calls) {
      expect(body.toString()).toContain('action_sha')
      expect(body.toString()).toContain(pin)
      expect(body.toString()).not.toContain(process.env.GITHUB_SHA)
    }
    expect(calls).toHaveLength(2)
  })
  it('never substitutes a caller commit or exports arbitrary refs', async () => {
    process.env.GITHUB_SHA = 'b2'.repeat(20)
    process.env.GITHUB_ACTION_REF = 'private-branch'
    initTelemetry(true, opts)
    recordResult('v2', true, true)
    await flushTelemetry()
    const { properties } = posthogEvent()
    expect(properties.action_sha).toBeUndefined()
    expect(properties.action_ref).toBeUndefined()
    expect(properties.rhun_version).toBeUndefined()
    for (const { body } of calls)
      expect(body.toString()).not.toMatch(/private-branch|(?:b2){20}/)
  })
  it('sends one personless event and one trace with step and total timings', async () => {
    initTelemetry(true, opts, Date.now() - 120)
    await withSpan('install.archive', async () => {
      await Promise.all([
        withSpan('download', async () => 1),
        withSpan('download', async () => 2)
      ])
      await withSpan('extract', async () => true)
    })
    await withSpan('verify', async () => true)
    recordResult('archive', false, true)
    await flushTelemetry()
    await flushTelemetry()
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(new URL(call.url).origin).toBe('https://w.elide.events')
      expect(call.body.toString()).not.toMatch(
        /private-|secret-token|secret\.local|private\.attribute/
      )
    }
    const event = posthogEvent()
    expect(event.event).toBe('setup-elide.install')
    expect(event.options.process_person_profile).toBe(false)
    expect(event.properties).toMatchObject({
      $geoip_disable: true,
      status: 'success',
      installer: 'archive',
      verified: true,
      cached: false,
      python: true,
      install_ms: expect.any(Number),
      download_ms: expect.any(Number),
      extract_ms: expect.any(Number),
      verify_ms: expect.any(Number),
      github_owner_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      github_repository_hash: expect.stringMatching(/^[a-f0-9]{64}$/)
    })
    expect(event.properties.duration_ms).toBeGreaterThanOrEqual(120)
    const otlp = calls.find(c => c.url.endsWith('/i/v1/traces'))!
    expect(otlp.headers.get('authorization')?.startsWith('Bearer phc_')).toBe(
      true
    )
    expect(otlp.headers.get('content-type')).toBe('application/x-protobuf')
    expect(
      otlp.body.includes(Buffer.from(event.properties.trace_id, 'hex'))
    ).toBe(true)
  })
  it('reports the ZIP installer and bootstrap stage without child telemetry', async () => {
    initTelemetry(true, { ...opts, installer: 'v2' })
    await withSpan('install.v2', () => withSpan('bootstrap', async () => true))
    recordRhunFormat('zip')
    recordResult('v2', false, true)
    await flushTelemetry()
    expect(posthogEvent().properties).toMatchObject({
      installer: 'v2',
      compression: 'zip',
      bootstrap_ms: expect.any(Number),
      verified: true
    })
    expect(calls).toHaveLength(2)
  })
  it('only records bounded Rhun timing fields and keeps raw installer data private', async () => {
    const op = {
      v: 2,
      event: 'complete',
      phase: 'extract',
      component: 'base',
      ok: true,
      elapsed_ms: 15,
      duration_ms: 12,
      path: 'private-path'
    }
    const selection = {
      ...op,
      event: 'selection',
      format: 'tzst',
      source: 'cdn',
      jobs: 4,
      digest_algorithm: 'sha256'
    }
    const output = [
      selection,
      { ...selection, component: 'python', source: 'github', format: 'zip' },
      op,
      { ...op, phase: 'publish', component: '' },
      { ...op, phase: 'verify', hash_us: 50 },
      { ...op, component: 'python', duration_ms: 5 },
      {
        ...op,
        phase: 'download',
        duration_ms: 7,
        transfer_mode: 'ranges',
        range_count: 7,
        retries: 0
      },
      { ...op, phase: 'download', component: 'python', duration_ms: 10 },
      { ...op, phase: 'verify', duration_ms: 16 },
      { ...op, component: 'private-token' },
      { ...op, event: 'result', release_verification: 'verified' }
    ]
      .map(e => JSON.stringify(e))
      .join('\n')
    initTelemetry(false, opts)
    recordRhunEvents(output, ['python'])
    expect(stepTimings().size).toBe(6)
    expect(stepTimings().get('rhun.python.extract')).toBe(5)
    expect(calls).toHaveLength(0)
    process.env.GITHUB_ACTION_REF = 'v5.0.0-rc.10'
    initTelemetry(true, { ...opts, installer: 'v2' }, Date.now() - 100)
    await withSpan('rhun', async () => recordRhunEvents(output, ['python']))
    await flushTelemetry()
    expect(posthogEvent().properties).toMatchObject({
      compression: 'tzst',
      action_ref: 'v5.0.0-rc.10',
      rhun_version: '0.12',
      rhun_base_source: 'cdn',
      rhun_python_format: 'zip',
      rhun_python_jobs: 4,
      rhun_base_transfer_mode: 'ranges',
      rhun_base_range_count: 7,
      rhun_base_retries: 0,
      rhun_base_hash_us: 50,
      rhun_publish_ms: 12,
      rhun_base_extract_ms: 12,
      download_ms: 10,
      extract_ms: 17,
      rhun_base_download_ms: 7,
      rhun_python_download_ms: 10,
      rhun_python_extract_ms: 5
    })
    for (const call of calls)
      expect(call.body.toString()).not.toContain('private-')
    expect(
      calls.some(c => c.body.toString().includes('rhun.python.extract'))
    ).toBe(true)
  })
  it('rejects malformed, incomplete and unsuccessful Rhun results', () => {
    for (const line of [
      '',
      '::error::secret',
      '{"v":1,"event":"start"}',
      '{"v":1,"event":"result","ok":false,"elapsed_ms":1}'
    ]) {
      expect(() => recordRhunEvents(line)).toThrow(
        'Invalid Rhun installation result'
      )
    }
  })
  it('separates recovered v2 errors from failed installs', async () => {
    initTelemetry(true, { ...opts, installer: 'v2' })
    const error = new Error('download failed: secret-token')
    await withSpan('bootstrap', async () => {
      throw error
    }).catch(recordFallback)
    recordResult('v1', false, true)
    await flushTelemetry()
    const { properties } = posthogEvent()
    expect(properties).toMatchObject({
      installer: 'v1',
      status: 'success',
      fallback_from: 'v2',
      fallback_stage: 'bootstrap',
      fallback_reason: 'network',
      verified: true
    })
    expect(properties.failed_stage).toBeUndefined()
    expect(JSON.stringify(properties)).not.toContain('secret-token')
  })
  it('names only confirmed public organization repositories', async () => {
    const repository = {
      full_name: 'demo/tools',
      owner: { type: 'Organization' },
      private: false,
      visibility: 'public'
    }
    process.env.GITHUB_REPOSITORY = repository.full_name
    for (const visible of [false, true]) {
      calls.length = 0
      writeFileSync(
        process.env.GITHUB_EVENT_PATH!,
        JSON.stringify({ repository: { ...repository, private: !visible } })
      )
      initTelemetry(true, opts)
      recordResult('none', true, false)
      await flushTelemetry()
      const props = posthogEvent().properties
      expect(props.github_repository).toBe(visible ? 'demo/tools' : undefined)
      expect(props.github_org).toBe(visible ? 'demo' : undefined)
      expect(props.cached).toBe(true)
    }
  })
  it('records errors without messages, stacks or unrecognized error codes', async () => {
    const err = Object.assign(new Error('invalid digest secret-token'), {
      code: 'private-id'
    })
    initTelemetry(true, opts)
    await expect(
      withSpan('hash', async () => {
        throw err
      })
    ).rejects.toBe(err)
    reportError(err)
    await flushTelemetry()
    expect(posthogEvent().properties).toMatchObject({
      status: 'error',
      failed_stage: 'hash',
      error_type: 'verification'
    })
    for (const { body } of calls)
      expect(body.toString()).not.toMatch(
        /invalid digest|secret-token|private-id|telemetry.test/
      )
  })
  it('sends a single nested OTLP trace to the enterprise collector without PostHog', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT =
      'https://collector.example/custom/'
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/json'
    process.env.OTEL_EXPORTER_OTLP_HEADERS =
      'authorization=Bearer%20enterprise,tenant=team%3D1'
    initTelemetry(true, opts)
    await withSpan('install.archive', async () =>
      withSpan('download', async () => true)
    )
    reportError(Object.assign(new Error('private-message'), { code: 'ENOSPC' }))
    await flushTelemetry()
    expect(calls).toHaveLength(1)
    const [{ url, headers, body }] = calls
    expect(url).toBe('https://collector.example/custom/v1/traces')
    expect(headers.get('authorization')).toBe('Bearer enterprise')
    expect(headers.get('tenant')).toBe('team=1')
    expect(headers.get('content-type')).toBe('application/json')
    expect(body.toString()).not.toMatch(
      /private-message|enterprise|phc_|secret-token|private\.attribute/
    )
    const spans = JSON.parse(body.toString()).resourceSpans[0].scopeSpans[0]
      .spans
    const [download, install, root] = spans
    expect(download.parentSpanId).toBe(install.spanId)
    expect(install.parentSpanId).toBe(root.spanId)
    expect(root.status.code).toBe(2)
    expect(body.toString()).toContain('ENOSPC')
  })
  it('respects per-signal URL, headers, timeout and protocol precedence', async () => {
    Object.assign(process.env, {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:4318/intake',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://other.example',
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=other',
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'tenant=one',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '100'
    })
    initTelemetry(true, opts)
    await flushTelemetry()
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://localhost:4318/intake')
    expect(calls[0].headers.get('tenant')).toBe('one')
    expect(calls[0].headers.has('authorization')).toBe(false)
  })
  it('never reroutes malformed or unsupported collector settings to Elide', async () => {
    for (const values of [
      { ENDPOINT: 'oops' },
      { ENDPOINT: 'file:///tmp/foo' },
      { ENDPOINT: 'https://user:pass@collector.example' },
      { HEADERS: 'authorization=secret' },
      { ENDPOINT: 'https://example.org', PROTOCOL: 'grpc' },
      { ENDPOINT: 'https://example.org', TIMEOUT: 'invalid' },
      { ENDPOINT: 'https://example.org', HEADERS: 'invalid' }
    ]) {
      for (const [key, value] of Object.entries(values))
        process.env[prefix + key] = value
      initTelemetry(true, opts)
      await flushTelemetry()
      for (const key of Object.keys(values)) delete process.env[prefix + key]
    }
    expect(calls).toHaveLength(0)
  })
  for (const [message, category] of [
    ['network secret-token', 'network'],
    ['secret-token', 'install']
  ]) {
    it(
      'reports the ' + category + ' category without error details',
      async () => {
        initTelemetry(true, opts)
        reportError(new Error(message))
        await flushTelemetry()
        expect(posthogEvent().properties.error_type).toBe(category)
        expect(JSON.stringify(posthogEvent())).not.toContain('secret-token')
      }
    )
  }
  it('contains a synchronous transport failure', async () => {
    globalThis.fetch = (() => {
      throw new Error('broken client')
    }) as typeof fetch
    initTelemetry(true, opts)
    await flushTelemetry()
    expect(calls).toHaveLength(0)
  })
  it('keeps exporter failure out of the log and exit status', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      globalThis.fetch = (async () => {
        throw new Error('offline')
      }) as typeof fetch
      initTelemetry(true, opts)
      reportError(new Error('rate limit'))
      await flushTelemetry()
      expect(error).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      error.mockRestore()
      warn.mockRestore()
    }
  })
})
