import { describe, it, expect } from 'bun:test'
import buildOptions, {
  normalizeArch,
  parseComponents,
  parseCompression,
  parseVerification,
  parseVerifier,
  normalizeChannel,
  normalizeOs,
  normalizeInstaller,
  validateInstallerForPlatform
} from '../src/options'

describe('action options', () => {
  it('should apply sensible defaults', () => {
    expect(buildOptions().cache).toBe(false)
    expect(buildOptions({ cache: true }).cache).toBe(true)
    expect(buildOptions()).not.toBeNull()
    expect(buildOptions({})).not.toBeNull()
    expect(buildOptions().os).toEqual(normalizeOs(process.platform))
    expect(buildOptions({}).os).toEqual(normalizeOs(process.platform))
    expect(buildOptions().arch).toEqual(normalizeArch(process.arch))
    expect(buildOptions({}).arch).toEqual(normalizeArch(process.arch))
  })
  it('should allow overriding the `os` or `arch`', () => {
    expect(buildOptions({ os: 'darwin' }).os).toEqual('darwin')
    expect(buildOptions({ os: 'windows' }).os).toEqual('windows')
    expect(buildOptions({ os: 'linux' }).os).toEqual('linux')
    expect(buildOptions({ arch: 'amd64' }).arch).toEqual('amd64')
    expect(buildOptions({ arch: 'aarch64' }).arch).toEqual('aarch64')
  })
  it('should normalize the `os` value', () => {
    // @ts-ignore
    expect(buildOptions({ os: 'macos' }).os).toEqual('darwin')
    // @ts-ignore
    expect(buildOptions({ os: 'mac' }).os).toEqual('darwin')
    // @ts-ignore
    expect(buildOptions({ os: 'win' }).os).toEqual('windows')
    // @ts-ignore
    expect(buildOptions({ os: 'win32' }).os).toEqual('windows')
  })
  it('should normalize the `arch` value', () => {
    // @ts-ignore
    expect(buildOptions({ arch: 'arm64' }).arch).toEqual('aarch64')
    // @ts-ignore
    expect(buildOptions({ arch: 'x64' }).arch).toEqual('amd64')
    // @ts-ignore
    expect(buildOptions({ arch: 'x86_64' }).arch).toEqual('amd64')
  })
  it('should allow overriding with custom `version`', () => {
    expect(buildOptions().version).toEqual('latest')
    expect(buildOptions({}).version).toEqual('latest')
    expect(buildOptions({ version: 'test' }).version).toEqual('test')
  })
  it('should export to the PATH unless otherwise directed', () => {
    expect(buildOptions().export_path).toBeTruthy()
    expect(buildOptions({}).export_path).toBeTruthy()
    expect(buildOptions({ export_path: true }).export_path).toBeTruthy()
    expect(buildOptions({ export_path: false }).export_path).toBeFalsy()
  })
  it('requires immutable releases and accepts Rhun compression overrides', () => {
    expect(normalizeInstaller(' V1 ')).toBe('v1')
    expect(normalizeInstaller(' V2 ')).toBe('v2')
    expect(normalizeInstaller(' RHUN ')).toBe('v2')
    expect(validateInstallerForPlatform('v2', 'linux').valid).toBe(true)
    expect(buildOptions({ installer: 'v2' }).verify).toBe('true')
    for (const compression of ['gzip', 'xz'] as const) {
      expect(buildOptions({ installer: 'v2', compression })).toMatchObject({
        installer: 'v2',
        compression,
        verify: 'true'
      })
      expect(buildOptions({ compression }).installer).toBe('archive')
    }
    for (const invalid of [
      { verify: 'false' },
      { version: 'local' },
      { custom_url: 'https://example.org' },
      { channel: 'nightly' }
    ] as const) {
      expect(buildOptions(invalid).installer).toEqual('archive')
      expect(() => buildOptions({ installer: 'v2', ...invalid })).toThrow(
        'Rhun'
      )
    }
  })
  it('defaults to verified Rhun for ordinary releases', () => {
    expect(buildOptions()).toMatchObject({ installer: 'v2', verify: 'true' })
    expect(
      buildOptions({ version: '1.6.4', components: ['python'] })
    ).toMatchObject({ installer: 'v2', verify: 'true' })
    expect(buildOptions({ installer: 'archive' }).verify).toBe('auto')
    expect(buildOptions({ installer: 'v1' }).installer).toBe('v1')
  })
  it('should allow overriding installer', () => {
    expect(buildOptions({ installer: 'shell' }).installer).toEqual('shell')
    expect(buildOptions({ installer: 'msi' }).installer).toEqual('msi')
    expect(buildOptions({ installer: 'pkg' }).installer).toEqual('pkg')
    expect(buildOptions({ installer: 'apt' }).installer).toEqual('apt')
    expect(buildOptions({ installer: 'rpm' }).installer).toEqual('rpm')
  })
})

describe('normalizeChannel', () => {
  it('defaults empty and unknown channels to release', () => {
    expect(normalizeChannel('')).toBe('release')
    expect(normalizeChannel('  ')).toBe('release')
    expect(normalizeChannel('unknown')).toBe('release')
  })

  it('recognizes explicit channels and the stable alias', () => {
    expect(normalizeChannel('release')).toBe('release')
    expect(normalizeChannel('stable')).toBe('release')
    expect(normalizeChannel(' Preview ')).toBe('preview')
    expect(normalizeChannel('NIGHTLY')).toBe('nightly')
  })
})

describe('normalizeInstaller', () => {
  it('should recognize all valid installer methods', () => {
    expect(normalizeInstaller('archive')).toEqual('archive')
    expect(normalizeInstaller('shell')).toEqual('shell')
    expect(normalizeInstaller('msi')).toEqual('msi')
    expect(normalizeInstaller('pkg')).toEqual('pkg')
    expect(normalizeInstaller('apt')).toEqual('apt')
    expect(normalizeInstaller('rpm')).toEqual('rpm')
  })
  it('should be case-insensitive', () => {
    expect(normalizeInstaller('ARCHIVE')).toEqual('archive')
    expect(normalizeInstaller('Shell')).toEqual('shell')
    expect(normalizeInstaller('MSI')).toEqual('msi')
  })
  it('should default unknown values to archive', () => {
    expect(normalizeInstaller('unknown')).toEqual('archive')
    expect(normalizeInstaller('')).toEqual('archive')
    expect(normalizeInstaller('  ')).toEqual('archive')
  })
})

describe('validateInstallerForPlatform', () => {
  it('should allow archive on any platform', () => {
    expect(validateInstallerForPlatform('archive', 'linux').valid).toBe(true)
    expect(validateInstallerForPlatform('archive', 'darwin').valid).toBe(true)
    expect(validateInstallerForPlatform('archive', 'windows').valid).toBe(true)
  })
  it('should allow shell on any platform', () => {
    expect(validateInstallerForPlatform('shell', 'linux').valid).toBe(true)
    expect(validateInstallerForPlatform('shell', 'darwin').valid).toBe(true)
    expect(validateInstallerForPlatform('shell', 'windows').valid).toBe(true)
  })
  it('should allow msi only on windows', () => {
    expect(validateInstallerForPlatform('msi', 'windows').valid).toBe(true)
    expect(validateInstallerForPlatform('msi', 'linux').valid).toBe(false)
    expect(validateInstallerForPlatform('msi', 'darwin').valid).toBe(false)
  })
  it('should allow pkg only on darwin', () => {
    expect(validateInstallerForPlatform('pkg', 'darwin').valid).toBe(true)
    expect(validateInstallerForPlatform('pkg', 'linux').valid).toBe(false)
    expect(validateInstallerForPlatform('pkg', 'windows').valid).toBe(false)
  })
  it('should allow apt only on linux', () => {
    expect(validateInstallerForPlatform('apt', 'linux').valid).toBe(true)
    expect(validateInstallerForPlatform('apt', 'darwin').valid).toBe(false)
    expect(validateInstallerForPlatform('apt', 'windows').valid).toBe(false)
  })
  it('should allow rpm only on linux', () => {
    expect(validateInstallerForPlatform('rpm', 'linux').valid).toBe(true)
    expect(validateInstallerForPlatform('rpm', 'darwin').valid).toBe(false)
    expect(validateInstallerForPlatform('rpm', 'windows').valid).toBe(false)
  })
  it('should include a reason for invalid combinations', () => {
    const result = validateInstallerForPlatform('msi', 'linux')
    expect(result.valid).toBe(false)
    expect(result.reason).toBeDefined()
    expect(result.reason).toContain('Windows')
  })
})

describe('components and verification', () => {
  it('accepts newline and comma lists, normalizes case and skips duplicates', () => {
    expect(parseComponents('  Python, python\r\nPYTHON\n')).toEqual(['python'])
    expect(parseComponents('')).toEqual([])
    expect(() => parseComponents('python, ruby')).toThrow('Unknown component')
  })
  it('validates compression preferences', () => {
    expect(parseCompression('')).toBe('auto')
    expect(parseCompression(' XZ ')).toBe('xz')
    expect(parseCompression('gzip')).toBe('gzip')
    expect(() => parseCompression('zstd')).toThrow('compression')
  })
  it('rejects ambiguous verification settings', () => {
    expect(parseVerifier('')).toBe('auto')
    expect(parseVerifier('API')).toBe('api')
    expect(() => parseVerifier('none')).toThrow('verifier')
    expect(parseVerification('')).toBe('auto')
    expect(parseVerification('TRUE')).toBe('true')
    expect(parseVerification('false')).toBe('false')
    expect(() => parseVerification('maybe')).toThrow('verify')
  })
})
