import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createGunzip } from 'node:zlib'

const run = promisify(execFile)

// Elide's xz blocks are large. Reserve room for tar and the rest of the job.
export function xzThreads(cpus: number, memory: number): number {
  return Math.max(1, Math.min(4, cpus, Math.floor(memory / (768 * 1024 ** 2))))
}

export async function extractTar(file: string, dest: string, xz: boolean) {
  await mkdir(dest, { recursive: true })
  const flags = ['--strip-components=1', '--no-same-owner', '-C', dest, '-f']
  if (xz) {
    const threads = xzThreads(availableParallelism(), process.availableMemory())
    await run('tar', ['-xJ', ...flags, file], {
      env: { XZ_DEFAULTS: `-T${threads}`, ...process.env }
    })
  } else {
    // Node's native inflate is faster than GNU gzip on Linux. Stream
    // only after checking the complete compressed archive against the attestation.
    const tar = run('tar', ['-x', ...flags, '-'])
    const stream = pipeline(
      createReadStream(file, { highWaterMark: 1024 * 1024 }),
      createGunzip({ chunkSize: 256 * 1024 }),
      tar.child.stdin!
    )
    // Let both finish before the caller cleans up the staging directory.
    const [extracted, inflated] = await Promise.allSettled([tar, stream])
    if (extracted.status === 'rejected') throw extracted.reason
    if (inflated.status === 'rejected') throw inflated.reason
  }
  return dest
}
