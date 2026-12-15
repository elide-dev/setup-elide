// CI runs this separately from the offline suite with a pinned builder.
// A disposable publisher signs tiny test archives while Elide backfills.
import { expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256 } from '../src/attestation'

const builder = process.env.TEST_RHUN_BUILDER
for (const format of ['zip', 'tzst', 'tgz', 'txz'])
  it.skipIf(!builder)(
    `verifies and installs a signed Rhun 0.9 ${format} runtime and Python overlay`,
    async () => {
      const pin = await Bun.file(
        join(import.meta.dirname, '../src/rhun-trust.json')
      ).json()
      expect(await sha256(builder!)).toBe(pin.sha256)
      const root = await mkdtemp(join(tmpdir(), 'rhun-'))
      const run = (exe: string, ...args: string[]) =>
        execFileSync(exe, args, {
          cwd: root,
          env: {
            PATH: '/usr/bin:/bin',
            HOME: root,
            GNUPGHOME: root,
            TMPDIR: root
          },
          timeout: 30000
        })
      try {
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
        await writeFile(
          join(root, 'release.rhun'),
          `Elide 1.6.4 39 aurora #A58AFF #28BBFF #4EEBCD
destination xdg elide ELIDE_HOME
manifest .elide-manifest
launcher elide
${files[0].row}
component python ${files[1].row}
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
        await writeFile(join(root, 'public.gpg'), key)
        run(
          '/bin/sh',
          builder!,
          '--prepare',
          'public.gpg',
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
          'public.gpg',
          'elide.run',
          'elide.run.sig',
          'installer.exe'
        )
        const home = join(root, 'output')
        // These local fixture archives have no GitHub release. Exercise the
        // builder directly with a complete set of independent digest pins.
        const offline = (dest: string, ...extra: string[]) =>
          run(
            '/bin/sh',
            builder!,
            '--run',
            'public.gpg',
            'installer.exe',
            '--trusted-stages',
            '0.7,0.8,current',
            '--current-policy',
            '--',
            '--strict-ci',
            '--events=jsonl-v2',
            '--archive=' + files[0].file,
            '--with-python=' + files[1].file,
            '--install-dir=' + dest,
            '--install-digest=' + files[0].digest,
            '--component-digest=python:sha256:' + files[1].digest,
            ...extra
          )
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
        // Keep the signature and length intact, changing only the overlay bytes.
        const bytes = await readFile(files[1].file)
        bytes[0] ^= 1
        await writeFile(files[1].file, bytes)
        const bad = join(root, 'tampered')
        expect(() => offline(bad)).toThrow()
        await expect(stat(bad)).rejects.toThrow()
      } finally {
        try {
          run('gpgconf', '--kill', 'gpg-agent')
        } finally {
          await rm(root, { recursive: true, force: true })
        }
      }
    },
    60000
  )
