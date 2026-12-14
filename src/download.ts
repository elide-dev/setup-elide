import { HttpClient } from '@actions/http-client'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

// Hash exactly the bytes written to the private staging file. Verification of
// the signed digest still gates all extraction, including the Rhun path.
export async function downloadAndHash(url: string, file: string) {
  const http = new HttpClient('setup-elide')
  try {
    const response = await http.get(url)
    if (response.message.statusCode !== 200) {
      response.message.destroy()
      throw new Error(
        `Release download failed (HTTP ${response.message.statusCode})`
      )
    }
    const hash = createHash('sha256')
    await pipeline(
      response.message,
      new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk)
          callback(null, chunk)
        }
      }),
      createWriteStream(file, { flags: 'wx', mode: 0o600 })
    )
    return hash.digest('hex')
  } finally {
    http.dispose()
  }
}
