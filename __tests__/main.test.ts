import {
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, jest, mock, spyOn } from 'bun:test'

// Create mock functions
const execMock = jest.fn().mockResolvedValue(0)
const getExecOutputMock = jest
  .fn()
  .mockResolvedValue({ stdout: '1.0.0\n', stderr: '', exitCode: 0 })
const whichMock = jest.fn()
const getInputMock = jest.fn().mockReturnValue('')
const setFailedMock = jest.fn()
const setOutputMock = jest.fn()
const debugMock = jest.fn()
const infoMock = jest.fn()
const warningMock = jest.fn()
const errorMock = jest.fn()
const noticeMock = jest.fn()
const addPathMock = jest.fn()
const groupMock = jest.fn(async (_name: string, fn: () => Promise<any>) => fn())
const summaryMock = {
  addHeading: jest.fn().mockReturnThis(),
  addDetails: jest.fn().mockReturnThis(),
  addCodeBlock: jest.fn().mockReturnThis(),
  addLink: jest.fn().mockReturnThis(),
  write: jest.fn().mockResolvedValue(undefined)
}
const downloadToolMock = jest.fn().mockResolvedValue('/tmp/install.sh')
const elideInfoMock = jest.fn().mockResolvedValue(undefined)
const obtainVersionMock = jest.fn().mockResolvedValue('1.0.0')
const initTelemetryMock = jest.fn()
const reportErrorMock = jest.fn()
const flushTelemetryMock = jest.fn().mockResolvedValue(undefined)

// Mock modules before any project imports
mock.module('octokit', () => ({
  Octokit: class {
    request = jest.fn().mockResolvedValue({
      data: { tag_name: '1.0.0', name: 'Elide 1.0.0' }
    })
  }
}))
mock.module('@actions/exec', () => ({
  exec: execMock,
  getExecOutput: getExecOutputMock
}))
mock.module('@actions/io', () => ({
  which: whichMock,
  mv: jest.fn(),
  cp: jest.fn(),
  rmRF: jest.fn(),
  mkdirP: jest.fn()
}))
mock.module('@actions/core', () => ({
  info: infoMock,
  debug: debugMock,
  error: errorMock,
  warning: warningMock,
  notice: noticeMock,
  getInput: getInputMock,
  getBooleanInput: jest.fn().mockReturnValue(true),
  setFailed: setFailedMock,
  setOutput: setOutputMock,
  addPath: addPathMock,
  group: groupMock,
  summary: summaryMock
}))
mock.module('../src/extract', () => ({
  extractTar: jest.fn().mockResolvedValue('/mock')
}))
mock.module('@actions/tool-cache', () => ({
  downloadTool: downloadToolMock,
  extractTar: jest.fn().mockResolvedValue('/mock'),
  extractZip: jest.fn().mockResolvedValue('/mock'),
  cacheDir: jest.fn().mockResolvedValue('/mock'),
  find: jest.fn()
}))
mock.module('../src/command', () => ({
  elideInfo: elideInfoMock,
  obtainVersion: obtainVersionMock,
  ElideCommand: { RUN: 'run', INFO: 'info' },
  ElideArgument: { VERSION: '--version' }
}))
const withSpanMock = jest.fn(async (_name: string, fn: () => Promise<any>) =>
  fn()
)
const recordResultMock = jest.fn()

mock.module('../src/telemetry', () => ({
  initTelemetry: initTelemetryMock,
  reportError: reportErrorMock,
  flushTelemetry: flushTelemetryMock,
  withSpan: withSpanMock,
  stepTimings: () =>
    new Map([
      ['download.runtime', 1500],
      ['extract', 880]
    ]),
  recordFallback: jest.fn(),
  recordRhunEvents: jest.fn(),
  recordRhunFormat: jest.fn(),
  recordResult: recordResultMock
}))

const main = await import('../src/main')
const { versionMatchesTag } = main
const { default: buildOptions, OptionName } = await import('../src/options')
const { ElideArch, ElideOS } = await import('../src/releases')
const { ActionOutputName } = await import('../src/main')

const setupMocks = () => {
  debugMock.mockImplementation((...args: unknown[]) =>
    console.debug.apply(console, Array.from(args))
  )
  infoMock.mockImplementation((...args: unknown[]) =>
    console.info.apply(console, Array.from(args))
  )
  warningMock.mockImplementation((...args: unknown[]) =>
    console.warn.apply(console, Array.from(args))
  )
  errorMock.mockImplementation((...args: unknown[]) =>
    console.error.apply(console, Array.from(args))
  )
  setFailedMock.mockImplementation(() => {})
}

describe('versionMatchesTag', () => {
  it('exact match', () => {
    expect(versionMatchesTag('1.0.0', '1.0.0')).toBe(true)
  })

  it('exact match with prerelease tag', () => {
    expect(versionMatchesTag('1.0.0-beta10', '1.0.0-beta10')).toBe(true)
  })

  it('exact match with build-metadata tag', () => {
    expect(versionMatchesTag('1.4.0+20260707', '1.4.0+20260707')).toBe(true)
  })

  it('build metadata on plain semver tag', () => {
    expect(versionMatchesTag('1.6.4+5108113', '1.6.4')).toBe(true)
  })

  it('build metadata on prerelease tag', () => {
    expect(versionMatchesTag('1.0.0-beta10+6f7ffa7', '1.0.0-beta10')).toBe(true)
  })

  it('different version with build metadata does not match', () => {
    expect(versionMatchesTag('1.6.5+5108113', '1.6.4')).toBe(false)
    expect(versionMatchesTag('1.6.40+5108113', '1.6.4')).toBe(false)
  })

  it('commit-hash suffix on plain semver tag', () => {
    expect(versionMatchesTag('1.0.0.6f7ffa7', '1.0.0')).toBe(true)
  })

  it('commit-hash suffix on prerelease tag', () => {
    expect(versionMatchesTag('1.0.0-beta10.6f7ffa7', '1.0.0-beta10')).toBe(true)
  })

  it('commit-hash suffix on build-metadata tag', () => {
    expect(versionMatchesTag('1.4.0+20260707.6f7ffa7', '1.4.0+20260707')).toBe(
      true
    )
  })

  it('different version — no match', () => {
    expect(versionMatchesTag('9.9.9', '1.0.0')).toBe(false)
  })

  it('binary ahead of requested prerelease — no match', () => {
    expect(versionMatchesTag('1.0.0', '1.0.0-beta10')).toBe(false)
  })

  it('tag is not a prefix without dot separator — no match', () => {
    // "1.0.01" must not match tag "1.0.0" (no dot between them)
    expect(versionMatchesTag('1.0.01', '1.0.0')).toBe(false)
  })

  it('binary build date does not match tag build date — no match', () => {
    expect(versionMatchesTag('1.4.0+20260708.6f7ffa7', '1.4.0+20260707')).toBe(
      false
    )
  })
})

describe('action', () => {
  beforeEach(() => {
    execMock.mockClear()
    getExecOutputMock.mockClear()
    whichMock.mockClear()
    getInputMock.mockClear()
    setFailedMock.mockClear()
    setOutputMock.mockClear()
    debugMock.mockClear()
    infoMock.mockClear()
    warningMock.mockClear()
    errorMock.mockClear()
    noticeMock.mockClear()
    addPathMock.mockClear()
    groupMock.mockClear()
    downloadToolMock.mockClear()
    elideInfoMock.mockClear()
    obtainVersionMock.mockClear()
    initTelemetryMock.mockClear()
    reportErrorMock.mockClear()
    flushTelemetryMock.mockClear()
    withSpanMock.mockClear()
    recordResultMock.mockClear()
    summaryMock.addHeading.mockClear()
    summaryMock.addDetails.mockClear()
    summaryMock.write.mockClear()
    summaryMock.addCodeBlock.mockClear()
    summaryMock.addLink.mockClear()

    getInputMock.mockImplementation((name: string) =>
      name === OptionName.INSTALLER ? 'archive' : ''
    )
    groupMock.mockImplementation(
      async (_name: string, fn: () => Promise<any>) => fn()
    )
    downloadToolMock.mockResolvedValue('/tmp/install.sh')
    execMock.mockResolvedValue(0)
    whichMock.mockResolvedValue('/mock/bin/elide')
    getExecOutputMock.mockResolvedValue({
      stdout: '1.0.0\n',
      stderr: '',
      exitCode: 0
    })
    elideInfoMock.mockResolvedValue(undefined)
    obtainVersionMock.mockResolvedValue('1.0.0')
    flushTelemetryMock.mockResolvedValue(undefined)
    withSpanMock.mockImplementation(
      async (_name: string, fn: () => Promise<any>) => fn()
    )
  })

  it('reads option inputs', async () => {
    setupMocks()
    await main.run()
    expect(setFailedMock).not.toHaveBeenCalled()
    expect(getInputMock).toHaveBeenCalledWith(OptionName.COMPONENTS)
    expect(getInputMock).toHaveBeenCalledWith(OptionName.VERIFY)
    expect(getInputMock).toHaveBeenCalledWith(OptionName.CHANNEL)
    expect(initTelemetryMock).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ channel: 'release' }),
      expect.any(Number)
    )
    expect(getInputMock).toHaveBeenCalledWith(OptionName.VERSION)
    expect(getInputMock).toHaveBeenCalledWith(OptionName.OS)
    expect(getInputMock).toHaveBeenCalledWith(OptionName.ARCH)
    expect(getInputMock).toHaveBeenCalledWith(OptionName.TOKEN)
    expect(getInputMock).toHaveBeenCalledWith(OptionName.CUSTOM_URL)
    expect(getInputMock).toHaveBeenCalledWith(OptionName.INSTALLER)
  })

  it('sets the `path` and `version` outputs', async () => {
    setupMocks()
    await main.run()
    expect(setFailedMock).not.toHaveBeenCalled()
    expect(setOutputMock).toHaveBeenCalledWith(
      ActionOutputName.PATH,
      expect.anything()
    )
    expect(setOutputMock).toHaveBeenCalledWith(
      ActionOutputName.VERSION,
      expect.anything()
    )
  })

  it('sets cached and installer outputs', async () => {
    setupMocks()
    await main.run({ force: true, installer: 'shell' })
    expect(setOutputMock).toHaveBeenCalledWith(ActionOutputName.CACHED, 'false')
    expect(setOutputMock).toHaveBeenCalledWith(
      ActionOutputName.INSTALLER,
      'shell'
    )
  })

  it('should initialize telemetry', async () => {
    setupMocks()
    await main.run()
    expect(initTelemetryMock).toHaveBeenCalled()
  })

  it('should flush telemetry in finally block', async () => {
    setupMocks()
    await main.run()
    expect(flushTelemetryMock).toHaveBeenCalled()
  })

  it('should report errors to telemetry on failure', async () => {
    setupMocks()
    infoMock.mockImplementation((msg: string) => {
      if (msg.includes('Options:')) throw new Error('oh noes')
    })
    await main.run()
    expect(reportErrorMock).toHaveBeenCalled()
    expect(setFailedMock).toHaveBeenCalled()
  })

  it('records the effective installer and cache and verification results', async () => {
    setupMocks()
    await main.run({ force: true, installer: 'shell' })
    expect(recordResultMock).toHaveBeenCalledWith('shell', false, false)
  })

  it('should wrap install in tracing spans', async () => {
    setupMocks()
    await main.run({ force: true, installer: 'shell' })
    expect(withSpanMock).toHaveBeenCalledWith(
      'install.shell',
      expect.any(Function)
    )
    expect(withSpanMock).toHaveBeenCalledWith('verify', expect.any(Function))
  })

  it('should use grouped output', async () => {
    setupMocks()
    await main.run({ force: true, installer: 'shell' })
    expect(groupMock).toHaveBeenCalledWith(
      '⚙️ Resolving options',
      expect.any(Function)
    )
    expect(groupMock).toHaveBeenCalledWith(
      '📦 Installing Elide via shell',
      expect.any(Function)
    )
    expect(groupMock).toHaveBeenCalledWith(
      '✅ Verifying installation',
      expect.any(Function)
    )
  })

  it('should write job summary on success', async () => {
    setupMocks()
    await main.run({ force: true, installer: 'shell' })
    expect(summaryMock.addHeading).toHaveBeenCalledWith(
      expect.stringContaining('⚡ Elide 1.0.0'),
      3
    )
    expect(summaryMock.addDetails).toHaveBeenCalledWith(
      '🔍 Installation details',
      expect.stringContaining('Release attestation')
    )
    expect(summaryMock.addDetails.mock.calls[0][1]).toContain('1.5s')
    expect(summaryMock.addDetails.mock.calls[0][1]).toContain('880ms')
    expect(summaryMock.write).toHaveBeenCalled()
  })

  it('should write error summary on failure', async () => {
    setupMocks()
    infoMock.mockImplementation((msg: string) => {
      if (msg.includes('Options:')) throw new Error('install boom')
    })
    await main.run()
    expect(summaryMock.addHeading).toHaveBeenCalledWith('Setup Elide Failed', 2)
    expect(summaryMock.addCodeBlock).toHaveBeenCalled()
    expect(summaryMock.write).toHaveBeenCalled()
  })

  it('should properly detect existing elide binary', async () => {
    whichMock.mockResolvedValueOnce('/some/path/to/an/elide/bin')
    const existing = await main.resolveExistingBinary()
    expect(existing).not.toBeNull()
    expect(existing).toEqual('/some/path/to/an/elide/bin')
  })

  it('should properly handle missing elide binary', async () => {
    whichMock.mockRejectedValueOnce(new Error('not found'))
    const existing = await main.resolveExistingBinary()
    expect(existing).toBeNull()
  })

  // --- Installer routing tests ---

  it('routes empty action inputs through verified Rhun and reports native execution', async () => {
    setupMocks()
    getInputMock.mockReturnValue('')
    const releases = await import('../src/releases')
    const download = spyOn(releases, 'downloadRelease').mockResolvedValueOnce({
      ...release,
      native: true
    })
    const home = process.env.ELIDE_HOME
    delete process.env.ELIDE_HOME
    try {
      obtainVersionMock.mockResolvedValueOnce('1.6.4')
      await main.run()
      expect(setFailedMock).not.toHaveBeenCalled()
      expect(download.mock.calls[0][0]).toMatchObject({
        installer: 'v2',
        verify: 'true',
        version: 'latest'
      })
      expect(setOutputMock).toHaveBeenCalledWith(
        ActionOutputName.INSTALLER,
        'v2'
      )
      expect(setOutputMock).toHaveBeenCalledWith(
        ActionOutputName.NATIVE,
        'true'
      )
    } finally {
      download.mockRestore()
      if (home !== undefined) process.env.ELIDE_HOME = home
    }
  })

  it('rejects unsupported verification and component requests before running any programs', async () => {
    for (const opts of [
      { verify: 'true', installer: 'shell' },
      { components: ['python'], custom_url: 'https://example.org/a.tgz' },
      { components: ['python'], version: 'local' }
    ] as const) {
      await main.run(opts)
    }
    expect(setFailedMock).toHaveBeenCalledTimes(3)
    expect(downloadToolMock).not.toHaveBeenCalled()
    expect(obtainVersionMock).not.toHaveBeenCalled()
  })

  it('never satisfies required verification from PATH', async () => {
    await main.run({ version: '1.0.0', verify: 'true' })
    expect(obtainVersionMock).not.toHaveBeenCalled()
    expect(setFailedMock).toHaveBeenCalledWith(
      expect.stringContaining('Cannot verify')
    )
  })

  it('routes Rhun through verified release lookup even when Elide is on PATH', async () => {
    whichMock.mockResolvedValueOnce('/bin/elide')
    await main.run({
      installer: 'v2',
      version: '1.0.0',
      components: ['python']
    })
    expect(obtainVersionMock).not.toHaveBeenCalled()
    expect(setFailedMock).toHaveBeenCalledWith(
      expect.stringContaining('Cannot verify')
    )
    expect(withSpanMock).toHaveBeenCalledWith(
      'install.v2',
      expect.any(Function)
    )
  })

  const release = {
    elideBin: '/tmp/v1/bin',
    elidePath: '/tmp/v1/bin/elide',
    elideHome: '/tmp/v1',
    version: { tag_name: 'v1.6.4', userProvided: true },
    verified: true,
    cached: false
  }
  it('retries a failed v2 bootstrap once with the same verified runtime and Python', async () => {
    const releases = await import('../src/releases')
    const download = spyOn(releases, 'downloadRelease')
      .mockImplementationOnce(async (_, resolved) => {
        if (resolved) resolved.version = release.version
        throw new Error('private https://example.test/?secret=value')
      })
      .mockResolvedValueOnce(release)
    try {
      obtainVersionMock.mockResolvedValueOnce('1.6.4')
      await main.run({
        installer: 'v2',
        version: 'latest',
        components: ['python'],
        verifier: 'api'
      })
      expect(download).toHaveBeenCalledTimes(2)
      expect(download.mock.calls[1][0]).toMatchObject({
        installer: 'v1',
        version: 'v1.6.4',
        components: ['python'],
        verify: 'true',
        verifier: 'api'
      })
      expect(warningMock.mock.calls[0][0]).toContain('v1')
      expect(warningMock.mock.calls[0][0]).not.toContain('secret')
      expect(setFailedMock).not.toHaveBeenCalled()
      expect(setOutputMock).toHaveBeenCalledWith('installer', 'v1')
      expect(setOutputMock).toHaveBeenCalledWith('verified', 'true')
      expect(recordResultMock).toHaveBeenCalledWith('v1', false, true)
      expect(addPathMock).toHaveBeenCalledTimes(1)
    } finally {
      download.mockRestore()
    }
  })
  it('discards partial v2 data before trying v1 at an explicit destination', async () => {
    const root = await mkdtemp(join(tmpdir(), 'elide-fallback-'))
    const install_path = join(root, 'elide')
    const releases = await import('../src/releases')
    const download = spyOn(releases, 'downloadRelease')
      .mockImplementationOnce(async opts => {
        expect(opts.install_path).not.toBe(install_path)
        await mkdir(opts.install_path)
        await writeFile(join(opts.install_path, 'partial'), 'partial')
        throw new Error('failed')
      })
      .mockImplementationOnce(async opts => {
        expect(opts.install_path).toBe(install_path)
        expect(await readdir(root)).toEqual([])
        return release
      })
    try {
      obtainVersionMock.mockResolvedValueOnce('1.6.4')
      await main.run({ installer: 'v2', version: '1.6.4', install_path })
      expect(download).toHaveBeenCalledTimes(2)
      expect(setFailedMock).not.toHaveBeenCalled()
    } finally {
      download.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })
  it('publishes a successful v2 installation at its requested path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'elide-staging-'))
    const install_path = join(root, 'elide')
    const releases = await import('../src/releases')
    const download = spyOn(releases, 'downloadRelease').mockImplementationOnce(
      async opts => {
        await mkdir(opts.install_path)
        await writeFile(join(opts.install_path, 'complete'), 'complete')
        return release
      }
    )
    try {
      obtainVersionMock.mockResolvedValueOnce('1.6.4')
      await main.run({ installer: 'v2', version: '1.6.4', install_path })
      expect(await readdir(install_path)).toEqual(['complete'])
      expect(setOutputMock).toHaveBeenCalledWith(
        'path',
        join(install_path, 'bin', 'elide')
      )
      expect(download).toHaveBeenCalledTimes(1)
    } finally {
      download.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })
  for (const kind of ['directory', 'file']) {
    it('preserves an existing ' + kind + ' during a v2 retry', async () => {
      const root = await mkdtemp(join(tmpdir(), 'elide-preserve-'))
      const file = join(root, 'original')
      await writeFile(file, 'preserve')
      const releases = await import('../src/releases')
      const download = spyOn(releases, 'downloadRelease').mockRejectedValueOnce(
        new Error('invalid destination')
      )
      try {
        await main.run({
          installer: 'v2',
          version: '1.6.4',
          install_path: kind === 'directory' ? root : file
        })
        expect(download).toHaveBeenCalledTimes(1)
        expect(download.mock.calls[0][0].installer).toBe('v1')
        expect(await Bun.file(file).text()).toBe('preserve')
        expect(setFailedMock).toHaveBeenCalled()
      } finally {
        download.mockRestore()
        await rm(root, { recursive: true, force: true })
      }
    })
  }

  it('never retries again or modifies PATH when both installers fail', async () => {
    const releases = await import('../src/releases')
    const download = spyOn(releases, 'downloadRelease')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('v1 attestation failed'))
    try {
      await main.run({ installer: 'v2', version: '1.6.4' })
      expect(download).toHaveBeenCalledTimes(2)
      expect(setFailedMock).toHaveBeenCalledWith('v1 attestation failed')
      expect(setOutputMock).not.toHaveBeenCalled()
      expect(addPathMock).not.toHaveBeenCalled()
    } finally {
      download.mockRestore()
    }
  })
  it('explicit v1 bypasses v2 and any existing executable on PATH', async () => {
    const releases = await import('../src/releases')
    const download = spyOn(releases, 'downloadRelease').mockResolvedValueOnce(
      release
    )
    try {
      obtainVersionMock.mockResolvedValueOnce('1.6.4')
      await main.run({ installer: 'v1', version: '1.6.4' })
      expect(download).toHaveBeenCalledTimes(1)
      expect(download.mock.calls[0][0].installer).toBe('v1')
      expect(setOutputMock).toHaveBeenCalledWith('installer', 'v1')
    } finally {
      download.mockRestore()
    }
  })

  for (const mismatch of [false, true]) {
    it(
      mismatch
        ? 'blocks PATH export on a Rhun version mismatch'
        : 'reports the Rhun installer and signature',
      async () => {
        const releases = await import('../src/releases')
        const download = spyOn(releases, 'downloadRelease').mockResolvedValue({
          elideBin: '/tmp/bin',
          elidePath: '/tmp/bin/elide',
          elideHome: '/tmp',
          version: { tag_name: 'v1.6.4', userProvided: true },
          verified: true,
          cached: true
        })
        try {
          obtainVersionMock.mockResolvedValue(mismatch ? '1.6.3' : '1.6.4')
          await main.run({ installer: 'v2', version: '1.6.4' })
          if (mismatch) {
            expect(download.mock.calls.map(([o]) => o.installer)).toEqual([
              'v2',
              'v1'
            ])
            expect(setFailedMock).toHaveBeenCalledWith(
              'Installed Elide version does not match the requested release'
            )
            expect(addPathMock).not.toHaveBeenCalled()
            expect(setOutputMock).not.toHaveBeenCalled()
          } else {
            expect(setOutputMock).toHaveBeenCalledWith('installer', 'v2')
            expect(summaryMock.addDetails.mock.calls[0][1]).toContain(
              'Rhun signature'
            )
            expect(setFailedMock).not.toHaveBeenCalled()
          }
        } finally {
          download.mockRestore()
        }
      }
    )
  }

  it('should use shell installer when specified', async () => {
    setupMocks()
    await main.run({ force: true, installer: 'shell' })
    expect(setFailedMock).not.toHaveBeenCalled()
    expect(infoMock).toHaveBeenCalledWith(
      expect.stringContaining('install script')
    )
  })

  it('should use apt installer when specified on linux', async () => {
    setupMocks()
    await main.run({
      force: true,
      os: 'linux',
      arch: 'amd64',
      installer: 'apt'
    })
    expect(setFailedMock).not.toHaveBeenCalled()
    expect(infoMock).toHaveBeenCalledWith(expect.stringContaining('apt'))
  })

  it('should use msi installer on windows', async () => {
    setupMocks()
    await main.run({
      force: true,
      os: 'windows',
      arch: 'amd64',
      installer: 'msi'
    })
    expect(setFailedMock).not.toHaveBeenCalled()
    expect(infoMock).toHaveBeenCalledWith(expect.stringContaining('MSI'))
  })

  it('should use pkg installer on darwin', async () => {
    setupMocks()
    await main.run({
      force: true,
      os: 'darwin',
      arch: 'aarch64',
      installer: 'pkg'
    })
    expect(setFailedMock).not.toHaveBeenCalled()
    expect(infoMock).toHaveBeenCalledWith(expect.stringContaining('PKG'))
  })

  it('should use rpm installer on linux', async () => {
    setupMocks()
    await main.run({
      force: true,
      os: 'linux',
      arch: 'amd64',
      installer: 'rpm'
    })
    expect(setFailedMock).not.toHaveBeenCalled()
    expect(infoMock).toHaveBeenCalledWith(expect.stringContaining('RPM'))
  })

  // --- Validation fallback ---

  it('should warn and fall back to archive for invalid installer/platform combo', async () => {
    setupMocks()
    await main.run({
      force: true,
      os: 'linux',
      arch: 'amd64',
      version: '1.0.0',
      installer: 'msi'
    })
    expect(warningMock).toHaveBeenCalledWith(
      expect.stringContaining("Installer 'msi' is not supported on linux"),
      expect.objectContaining({ title: 'Installer Fallback' })
    )
    expect(setFailedMock).not.toHaveBeenCalled()
  })

  // --- Existing behavior preserved ---

  it('should be able to force installation of specific version', async () => {
    setupMocks()
    await main.run({
      installer: 'archive',
      force: true,
      version: '1.0.0-alpha9'
    })
    expect(setFailedMock).not.toHaveBeenCalled()
    expect(setOutputMock).toHaveBeenCalledWith(
      ActionOutputName.PATH,
      expect.anything()
    )
  })

  it('should gracefully handle post-install info failure', async () => {
    setupMocks()
    elideInfoMock.mockRejectedValueOnce(new Error('info boom'))
    const debug = process.env.RUNNER_DEBUG
    try {
      process.env.RUNNER_DEBUG = '1'
      await main.run({ force: true, installer: 'shell' })
    } finally {
      if (debug === undefined) delete process.env.RUNNER_DEBUG
      else process.env.RUNNER_DEBUG = debug
    }
    expect(setFailedMock).not.toHaveBeenCalled()
    expect(debugMock).toHaveBeenCalledWith(
      expect.stringContaining('Post-install info failed; proceeding anyway')
    )
  })

  it('should preserve existing binary when version matches "local"', async () => {
    setupMocks()
    whichMock.mockResolvedValue('/existing/elide')
    obtainVersionMock.mockResolvedValue('1.0.0')
    await main.run({ version: 'local' })
    expect(setOutputMock).toHaveBeenCalledWith(
      ActionOutputName.PATH,
      '/existing/elide'
    )
    expect(setOutputMock).toHaveBeenCalledWith(
      ActionOutputName.VERSION,
      '1.0.0'
    )
    expect(noticeMock).toHaveBeenCalledWith(
      expect.stringContaining('preserved'),
      expect.objectContaining({ title: 'Already Installed' })
    )
  })

  it('should warn on version mismatch', async () => {
    setupMocks()
    obtainVersionMock.mockResolvedValueOnce('1.0.0').mockResolvedValue('9.9.9')
    await main.run({ force: true, installer: 'shell', version: '1.0.0' })
    expect(warningMock).toHaveBeenCalledWith(
      expect.stringContaining('Elide version mismatch'),
      expect.objectContaining({ title: 'Version Mismatch' })
    )
  })

  it('should use downloadRelease for custom_url', async () => {
    setupMocks()
    downloadToolMock.mockResolvedValue('/tmp/custom-elide.tgz')
    await main.run({
      force: true,
      custom_url: 'https://example.com/elide.tgz',
      version_tag: '1.0.0-custom'
    })
    expect(downloadToolMock).toHaveBeenCalledWith(
      'https://example.com/elide.tgz'
    )
    expect(setFailedMock).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')(
    'exports only elide even when its distribution contains a compiler',
    async () => {
      setupMocks()
      const previous = process.env.RUNNER_TEMP
      const dir = await mkdtemp(join(tmpdir(), 'elide with spaces-'))
      try {
        process.env.RUNNER_TEMP = dir
        await writeFile(join(dir, 'cc'), 'bundled compiler')
        await writeFile(join(dir, 'elide'), 'runtime')
        whichMock.mockResolvedValue(join(dir, 'elide'))
        getInputMock.mockImplementation((name: string) => {
          if (name === OptionName.EXPORT_PATH) return 'elide-only'
          if (name === OptionName.INSTALLER) return 'shell'
          return ''
        })
        await main.run()
        expect(setFailedMock).not.toHaveBeenCalled()
        expect(addPathMock).toHaveBeenCalledTimes(1)
        const bin = addPathMock.mock.calls[0][0]
        expect(await readdir(bin)).toEqual(['elide'])
        expect(await readlink(join(bin, 'elide'))).toBe(join(dir, 'elide'))
      } finally {
        if (previous === undefined) delete process.env.RUNNER_TEMP
        else process.env.RUNNER_TEMP = previous
        await rm(dir, { recursive: true, force: true })
      }
    }
  )

  it('should not export to path when export_path is false', async () => {
    setupMocks()
    await main.run({ force: true, export_path: false, installer: 'shell' })
    expect(addPathMock).not.toHaveBeenCalled()
    expect(setFailedMock).not.toHaveBeenCalled()
  })

  const itShouldReject = (os: string, arch: string) => {
    it(`should reject ${os}/${arch} as unsupported`, async () => {
      setupMocks()
      const t = () => {
        const err = main.notSupported(buildOptions({ os, arch } as any))
        if (err) throw err
      }
      expect(t).toThrow()
      getInputMock.mockImplementation((name: string): string => {
        switch (name) {
          case OptionName.OS:
            return os
          case OptionName.ARCH:
            return arch
          default:
            return ''
        }
      })
      await main.run({ os, arch } as any)
      expect(setFailedMock).toHaveBeenCalled()
    })
  }
  const itShouldAllow = (os: string, arch: string) => {
    it(`should allow ${os}/${arch} as supported`, () => {
      setupMocks()
      const t = () => {
        const err = main.notSupported(buildOptions({ os, arch } as any))
        if (err) throw err
      }
      expect(t).not.toThrow()
    })
  }

  // test rejected platforms
  itShouldReject(ElideOS.WINDOWS, ElideArch.ARM64)

  // test allowed platforms
  itShouldAllow(ElideOS.LINUX, ElideArch.AMD64)
  itShouldAllow(ElideOS.MACOS, ElideArch.ARM64)
  itShouldAllow(ElideOS.MACOS, ElideArch.AMD64)
  itShouldAllow(ElideOS.WINDOWS, ElideArch.AMD64)
})
