// CI runs this separately from the offline suite with a pinned builder.
// A disposable publisher signs tiny test archives while Elide backfills.
import { createHash, randomBytes } from 'node:crypto'
import { expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256 } from '../src/attestation'

const builder = process.env.TEST_RHUN_BUILDER

type Run = (exe: string, ...args: string[]) => Buffer
async function withBuilder(
  test: (
    root: string,
    run: Run,
    sign: (rows: string) => Promise<void>
  ) => Promise<void>
) {
  const pin = await Bun.file(
    join(import.meta.dirname, '../src/rhun-trust.json')
  ).json()
  expect(pin.builder).toBe(
    `https://github.com/elide-dev/rhun/releases/download/${pin.version}/rhun.exe`
  )
  expect(await sha256(builder!)).toBe(pin.sha256)
  const root = await mkdtemp(join(tmpdir(), 'rhun-'))
  const run = (exe: string, ...args: string[]) =>
    execFileSync(exe, args, {
      cwd: root,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: root,
        GNUPGHOME: root,
        RUNNER_TOOL_CACHE: root,
        TMPDIR: root
      },
      timeout: 30000
    })
  try {
    const sign = async (rows: string) => {
      await writeFile(
        join(root, 'release.rhun'),
        `Elide 1.6.4 39 aurora #A58AFF #28BBFF #4EEBCD
destination xdg elide ELIDE_HOME
manifest .elide-manifest
launcher elide
${rows}
`
      )
      run(
        'gpg',
        '--batch',
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        '',
        '--quick-gen-key',
        'Fixture <test@example.invalid>',
        'rsa2048',
        'sign',
        '1d'
      )
      const key = run('gpg', '--export')
      await writeFile(join(root, 'release.gpg'), key)
      run(
        '/bin/sh',
        builder!,
        '--prepare',
        'release.gpg',
        'release.rhun',
        'elide.run'
      )
      run(
        'gpg',
        '--batch',
        '--digest-algo',
        'SHA256',
        '--detach-sign',
        'elide.run'
      )
      run(
        '/bin/sh',
        builder!,
        '--seal',
        'release.gpg',
        'elide.run',
        'elide.run.sig',
        'installer.exe'
      )
    }
    await test(root, run, sign)
  } finally {
    try {
      run('gpgconf', '--kill', 'gpg-agent')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}

// Reproduce the 1.6.4 Linux AMD64 descriptor without expanded sizes. Planning
// uses the real GitHub proof but never fetches the archives.
it.skipIf(!builder)(
  'selects ZIP with two workers at 1 Gbps and honors an explicit xz request',
  async () => {
    await withBuilder(async (root, run, sign) => {
      await sign(`linux amd64 base default glibc>=2.17 zip 671519713 1d20070b4df4e35c6aec828963e80966eaba4cbdc92dc89f544b4a63fb276a98 https://dl.elide.dev/artifacts/release/1.6.4/elide.linux-amd64.zip
linux amd64 base default glibc>=2.17 tgz 669967918 daaf0e1db5b18ba0bfbb8193bbb2c2cb0f730a944e63fc19161fcf440d4339a1 https://dl.elide.dev/artifacts/release/1.6.4/elide.linux-amd64.tgz
linux amd64 base default glibc>=2.17 txz 471950632 0eb9c2bb1dca1d0f4d4c457f0f227f2441193de56c0c0f4bd3aee6017a5e1fc9 https://dl.elide.dev/artifacts/release/1.6.4/elide.linux-amd64.txz`)
      const plan = (...extra: string[]) =>
        JSON.parse(
          run(
            '/bin/sh',
            builder!,
            '--run',
            'release.gpg',
            'installer.exe',
            '--trusted-stages',
            '0.7,0.8,0.9,0.10,current',
            '--current-policy',
            '--',
            '--strict-ci',
            '--github',
            '--allow-origin=https://dl.elide.dev',
            '--expect-release=elide-dev/elide@v1.6.4',
            '--require-release-attestation',
            '--release-bundle=' +
              join(import.meta.dirname, 'fixtures/elide-v1.6.4.json'),
            '--install-dir=' + join(root, 'output'),
            '--jobs=2',
            '--mbps=1000',
            '--plan',
            '--json',
            ...extra
          ).toString()
        )
      expect(plan()).toMatchObject({ jobs: 2, format: 'zip' })
      expect(plan('--installer-format=txz').format).toBe('txz')
    })
  },
  60000
)

for (const format of ['zip', 'tzst', 'tgz', 'txz'])
  it.skipIf(!builder)(
    `verifies and installs a signed Rhun 0.12 ${format} runtime and Python overlay`,
    async () => {
      await withBuilder(async (root, run, sign) => {
        await mkdir(join(root, 'bin'))
        await mkdir(join(root, 'conf/components'), { recursive: true })
        await writeFile(join(root, 'bin/elide'), 'fixture', { mode: 0o755 })
        await writeFile(
          join(root, 'conf/components/python'),
          'version=1.6.4\nplatform=linux-amd64\n'
        )
        for (const [name, path] of [
          ['base', 'bin/elide'],
          ['python', 'conf/components/python']
        ]) {
          if (format === 'zip') run('zip', '-q', name + '.zip', path)
          else
            run(
              'tar',
              '--format=ustar',
              format === 'tzst'
                ? '--zstd'
                : format === 'txz'
                  ? '--xz'
                  : '--gzip',
              '-cf',
              name + '.' + format,
              path
            )
        }
        const files = await Promise.all(
          ['base', 'python'].map(async name => {
            const file = join(root, name + '.' + format)
            const digest = await sha256(file)
            const row = `linux amd64 base default glibc>=2.17 ${format} ${(await stat(file)).size} ${digest} https://dl.elide.dev/artifacts/release/1.6.4/elide.${name === 'base' ? '' : 'python.'}linux-amd64.${format}`
            return { file, digest, row }
          })
        )
        await sign(`${files[0].row}\ncomponent python ${files[1].row}`)
        const home = join(root, 'output')
        // These local fixture archives have no GitHub release. Exercise the
        // builder directly with a complete set of independent digest pins.
        const install = (dest: string, cache: boolean, ...extra: string[]) =>
          run(
            '/bin/sh',
            builder!,
            '--run',
            'release.gpg',
            'installer.exe',
            '--trusted-stages',
            '0.7,0.8,0.9,0.10,current',
            '--current-policy',
            '--',
            '--strict-ci',
            '--events=jsonl-v2',
            ...(cache
              ? [
                  '--tool-cache',
                  '--with-python',
                  '--allow-origin=https://dl.elide.dev'
                ]
              : [
                  '--archive=' + files[0].file,
                  '--with-python=' + files[1].file
                ]),
            '--install-dir=' + dest,
            '--install-digest=' + files[0].digest,
            '--component-digest=python:sha256:' + files[1].digest,
            ...extra
          )
        const offline = (dest: string, ...extra: string[]) =>
          install(dest, false, ...extra)
        const rejected = join(root, 'unverified')
        expect(() =>
          offline(
            rejected,
            '--expect-release=elide-dev/elide@v1.6.4',
            '--require-release-attestation'
          )
        ).toThrow()
        await expect(stat(rejected)).rejects.toThrow()
        const events = offline(home)
          .toString()
          .trim()
          .split('\n')
          .map(line => JSON.parse(line))
        expect(
          events.filter(e => e.event === 'selection').map(e => e.format)
        ).toEqual([format, format])
        expect(events.at(-1)).toMatchObject({
          v: 2,
          event: 'result',
          release_verification: 'absent',
          ok: true
        })
        expect(await readFile(join(home, 'bin/elide'), 'utf8')).toBe('fixture')
        expect(
          await readFile(join(home, 'conf/components/python'), 'utf8')
        ).toContain('version=1.6.4')
        const cache = join(root, 'rhun-archives-v1')
        await mkdir(cache)
        for (const { file, digest } of files)
          await writeFile(join(cache, digest), await readFile(file))
        const cached = install(join(root, 'restored'), true)
          .toString()
          .trim()
          .split('\n')
          .map(line => JSON.parse(line))
        expect(
          cached.filter(e => e.event === 'selection').map(e => e.source)
        ).toEqual(['cache', 'cache'])
        expect(cached.at(-1).ok).toBe(true)
        // Keep the signature and length intact, changing only the overlay bytes.
        const bytes = await readFile(files[1].file)
        bytes[0] ^= 1
        await writeFile(files[1].file, bytes)
        const bad = join(root, 'tampered')
        await writeFile(join(cache, files[1].digest), bytes)
        expect(() => install(bad, true)).toThrow()
        await expect(stat(bad)).rejects.toThrow()
        expect(() => offline(bad)).toThrow()
        await expect(stat(bad)).rejects.toThrow()
      })
    },
    60000
  )

it.skipIf(!builder)(
  'installs signed Zstandard chunks and rejects a damaged tail before publication',
  async () => {
    await withBuilder(async (root, run, sign) => {
      const chunkSize = 4 << 20
      const payload = randomBytes(chunkSize + 65536)
      await mkdir(join(root, 'bin'))
      await writeFile(join(root, 'bin/elide'), payload, { mode: 0o755 })
      run('tar', '--format=ustar', '--zstd', '-cf', 'base.tzst', 'bin/elide')
      const file = join(root, 'base.tzst')
      const bytes = await readFile(file)
      const digest = await sha256(file)
      const hashes = []
      for (let offset = 0; offset < bytes.length; offset += chunkSize)
        hashes.push(
          createHash('sha256')
            .update(bytes.subarray(offset, offset + chunkSize))
            .digest('hex')
        )
      expect(hashes.length).toBe(2)
      await sign(`linux amd64 base default tzst ${bytes.length} ${digest} https://dl.elide.dev/base.tzst
chunks-sha256 ${hashes.join(' ')}`)
      const install = (home: string) =>
        run(
          '/bin/sh',
          builder!,
          '--run',
          'release.gpg',
          'installer.exe',
          '--trusted-stages',
          '0.7,0.8,0.9,0.10,current',
          '--current-policy',
          '--',
          '--strict-ci',
          '--events=jsonl-v2',
          '--jobs=2',
          '--archive=' + file,
          '--install-dir=' + home,
          '--install-digest=' + digest
        )
      const home = join(root, 'verified')
      const events = install(home)
        .toString()
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
      expect(events.at(-1)).toMatchObject({ event: 'result', ok: true })
      expect((await readFile(join(home, 'bin/elide'))).equals(payload)).toBe(
        true
      )
      bytes[chunkSize] ^= 1
      await writeFile(file, bytes)
      const damaged = join(root, 'damaged')
      expect(() => install(damaged)).toThrow()
      await expect(stat(damaged)).rejects.toThrow()
    })
  },
  60000
)
