import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadAsset } from '../src/download'
import { rhunCommand } from '../src/rhun-command'
import { extractNative, nativeHelper } from '../src/native'
import hashes from '../src/native-hashes.json'

async function isolated(test: (work: string) => Promise<void>) {
  const work = await mkdtemp(join(tmpdir(), 'native-test-'))
  try {
    await test(work)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

describe('release transfers', () => {
  it('hashes parallel ranges in file order for verified v1 recovery', async () => {
    await isolated(async work => {
      const block = 16 * 1024 * 1024
      const size = 4 * block + 7
      const seen: number[] = []
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(
            req.headers.get('range')!
          )!
          const start = Number(a)
          const end = Number(b)
          seen.push(start)
          if (start === block) await Bun.sleep(30)
          return new Response(Buffer.alloc(end - start + 1, start / block), {
            status: 206,
            headers: { 'content-range': `bytes ${start}-${end}/${size}` }
          })
        }
      })
      try {
        const file = join(work, 'asset')
        const digest = await downloadAsset(server.url.href, file, size)
        expect(seen.sort((a, b) => a - b)).toEqual([
          0,
          block,
          2 * block,
          3 * block,
          4 * block
        ])
        const expected = createHash('sha256')
        for (let i = 0; i < 5; i++)
          expected.update(Buffer.alloc(i === 4 ? 7 : block, i))
        expect(digest).toBe(expected.digest('hex'))
        expect(
          createHash('sha256')
            .update(await readFile(file))
            .digest('hex')
        ).toBe(digest)
      } finally {
        server.stop(true)
      }
    })
  }, 15000)

  it('rejects invalid range boundaries and truncated responses', async () => {
    await isolated(async work => {
      const size = 64 * 1024 * 1024
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          return new Response('short', {
            status: 206,
            headers: {
              'content-range': req.url.endsWith('wrong')
                ? 'bytes 0-4/5'
                : `bytes 0-16777215/${size}`
            }
          })
        }
      })
      try {
        for (const path of ['wrong', 'short'])
          await expect(
            downloadAsset(server.url + path, join(work, path), size)
          ).rejects.toThrow('range')
      } finally {
        server.stop(true)
      }
    })
  })
  it('hashes the exact response and rejects HTTP errors', async () => {
    await isolated(async work => {
      const bytes = Buffer.from([0, 255, 17, 8, 0])
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: req =>
          req.url.endsWith('/asset')
            ? new Response(bytes)
            : new Response(null, { status: 404 })
      })
      try {
        const file = join(work, 'asset')
        expect(await downloadAsset(server.url + 'asset', file, undefined)).toBe(
          createHash('sha256').update(bytes).digest('hex')
        )
        expect(await readFile(file)).toEqual(bytes)
        await expect(
          downloadAsset(server.url + 'missing', join(work, 'bad'), undefined)
        ).rejects.toThrow('404')
        expect(existsSync(join(work, 'bad'))).toBe(false)
      } finally {
        server.stop(true)
      }
    })
  })
})

describe('bundled extractors', () => {
  for (const [name, hash] of Object.entries(hashes)) {
    it(`checks the pinned ${name} executable`, async () => {
      const bytes = await readFile(
        join(import.meta.dirname, '../dist/native', name)
      )
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(hash)
    })
  }
  const supported =
    (process.platform === 'linux' && ['arm64', 'x64'].includes(process.arch)) ||
    (process.platform === 'darwin' && process.arch === 'arm64')
  it.skipIf(!supported)(
    'passes identical literal arguments for native and portable Rhun',
    async () => {
      await isolated(async root => {
        const work = join(root, 'bootstrap with spaces')
        await mkdir(work)
        const driver = (await nativeHelper())!
        for (const exe of ['rhun.exe', 'installer.exe']) {
          await writeFile(
            join(work, exe),
            `#!/bin/sh
printf '%s\\n' "$0" "$@"
`,
            { mode: 0o700 }
          )
        }
        const base = [
          '--install-dir=' + join(root, 'runtime $(false)'),
          '--mbps=1000',
          '--github'
        ]
        for (const mode of ['verify', 'plan', 'install', 'events']) {
          for (const paths of mode === 'verify'
            ? [[]]
            : [
                base,
                [
                  ...base,
                  '--with-python',
                  '--jobs=4',
                  '--install-digest=' + 'a'.repeat(64)
                ]
              ]) {
            const actual = execFileSync(driver, [mode, work, ...paths], {
              encoding: 'utf8'
            })
            expect(actual.trim().split('\n')).toEqual(
              rhunCommand(mode, work, paths)
            )
          }
        }
        for (const paths of [
          ['other', work],
          ['install', work, 'rel', '/archive'],
          ['plan', work, ...base, 'python']
        ]) {
          expect(() => execFileSync(driver, paths)).toThrow()
        }
      })
    }
  )
  it.skipIf(!supported)(
    'unpacks a release and discards partial results after a bad CRC or unsafe link',
    async () => {
      await isolated(async work => {
        const source = join(work, 'source')
        const file = join(work, 'runtime.tgz')
        const dest = join(work, 'runtime')
        await mkdir(join(source, 'bin'), { recursive: true })
        await writeFile(join(source, 'bin/elide'), 'runtime', { mode: 0o755 })
        const pack = () =>
          execFileSync('tar', ['-czf', file, '-C', source, './bin'])
        pack()
        expect(await extractNative(file, work)).toBe(true)
        expect(await readFile(join(dest, 'bin/elide'), 'utf8')).toBe('runtime')
        await rm(dest, { recursive: true })
        const data = await readFile(file)
        data[data.length - 8] ^= 1
        await writeFile(file, data)
        expect(await extractNative(file, work)).toBe(false)
        expect(existsSync(dest)).toBe(false)
        await symlink('../../outside', join(source, 'bin/escape'))
        pack()
        expect(await extractNative(file, work)).toBe(false)
        expect(existsSync(dest)).toBe(false)
      })
    }
  )
})
