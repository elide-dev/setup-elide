// CI runs this separately from the offline suite with a pinned builder.
// A disposable publisher signs tiny test archives while Elide backfills.
import { expect, it, mock } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256 } from '../src/attestation'
import { stepTimings } from '../src/telemetry'

const builder = process.env.TEST_RHUN_BUILDER
for (const format of ['zip', 'tzst', 'tgz', 'txz'])
  it.skipIf(!builder)(
    `verifies and installs a signed Rhun 0.8 ${format} runtime and Python overlay`,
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
        mock.module('../src/rhun-trust.json', () => ({
          default: { ...pin, publicKey: key.toString('base64') }
        }))
        mock.module('@actions/tool-cache', () => ({
          downloadTool: async (url: string, dest: string) => {
            await copyFile(
              url === pin.builder ? builder! : join(root, 'installer.exe'),
              dest
            )
            return dest
          }
        }))
        const { planRhun, installRhun } = await import('../src/rhun')
        const home = join(root, 'output')
        const plan = await planRhun(
          root,
          'v1.6.4',
          'linux-amd64',
          ['python'],
          home,
          'auto'
        )
        expect(plan.driver.helper).toBeTruthy()
        expect(plan.driver.events).toBe(true)
        expect(plan.items.map(i => i.format)).toEqual([format, format])
        expect(plan.args).toContain('--github')
        expect(plan.args).toContain('--with-python')
        expect(plan.args).toContain('--install-digest=' + files[0].digest)
        const digests = new Map(
          plan.items.map((item, i) => [item.name, files[i].digest])
        )
        // Offline fixture only. Route the signed plan to the same bytes on
        // disk. CI's action matrix exercises real online transport.
        const offline = (dest: string) => ({
          ...plan,
          args: [
            '--install-dir=' + dest,
            ...plan.args
              .slice(1)
              .filter(a => a !== '--with-python' && a !== '--github'),
            '--archive=' + files[0].file,
            '--with-python=' + files[1].file
          ]
        })
        await installRhun(offline(home), digests)
        expect(await readFile(join(home, 'bin/elide'), 'utf8')).toBe('fixture')
        expect(
          await readFile(join(home, 'conf/components/python'), 'utf8')
        ).toContain('version=1.6.4')
        expect(stepTimings().has('rhun.base.extract')).toBe(true)
        expect(stepTimings().has('rhun.python.overlay')).toBe(true)
        // Keep both the trusted plan and length intact, changing only the staged bytes.
        const bytes = await readFile(files[1].file)
        bytes[0] ^= 1
        await writeFile(files[1].file, bytes)
        const bad = join(root, 'tampered')
        await expect(installRhun(offline(bad), digests)).rejects.toThrow(
          'installation failed'
        )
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
