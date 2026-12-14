import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { sha256 } from './attestation'
import hashes from './native-hashes.json' with { type: 'json' }

const run = promisify(execFile)

export async function nativeHelper() {
  const host = `${process.platform === 'darwin' ? 'macos' : process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`
  if (!Object.hasOwn(hashes, host)) return
  const helper = fileURLToPath(
    new URL(`../dist/native/${host}`, import.meta.url)
  )
  try {
    if ((await sha256(helper)) === hashes[host as keyof typeof hashes])
      return helper
  } catch {
    return undefined
  }
  return undefined
}

// Only for verified base runtimes. The caller owns a fresh, private work tree.
export async function extractNative(file: string, work: string) {
  const helper = await nativeHelper()
  if (!helper) return false
  const home = join(work, 'runtime')
  await mkdir(home)
  try {
    await run(helper, [resolve(file)], {
      cwd: home,
      env: { PATH: '/usr/bin:/bin', HOME: work, TMPDIR: work },
      timeout: 300_000
    })
    if (existsSync(join(home, 'bin/elide'))) return true
  } catch {
    // A noexec mount or unsupported archive layout can require system tar.
  }
  await rm(home, { recursive: true, force: true })
  return false
}
