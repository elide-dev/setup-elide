import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { promisify } from 'node:util'
import { repository, verifyWithApi } from './sigstore'

const run = promisify(execFile)

type Subject = { name?: string; digest?: { sha256?: string } }

// Only consume the verified statement, never the unverified bundle payload.
export function releaseDigests(json: string, tag: string): Map<string, string> {
  return statementDigests(JSON.parse(json)?.verificationResult?.statement, tag)
}

function statementDigests(
  statement: {
    predicateType?: string
    predicate?: { repository?: string; tag?: string }
    subject?: Subject[]
  },
  tag: string
): Map<string, string> {
  if (
    statement?.predicateType !==
      'https://in-toto.io/attestation/release/v0.2' ||
    statement.predicate?.repository !== repository ||
    statement.predicate?.tag !== tag ||
    !Array.isArray(statement.subject)
  ) {
    throw new Error(`Unexpected release attestation for ${repository}@${tag}`)
  }

  const digests = new Map<string, string>()
  for (const { name, digest } of statement.subject) {
    if (!name) continue
    if (
      digests.has(name) ||
      !digest?.sha256 ||
      !/^[a-f0-9]{64}$/.test(digest.sha256)
    ) {
      throw new Error(`Invalid or ambiguous attested digest for ${name}`)
    }
    digests.set(name, digest.sha256)
  }
  return digests
}

// Verify once per release, in parallel with the archive transfers.
export async function verifyRelease(tag: string, token?: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(tag)) {
    throw new Error('Invalid release tag')
  }
  try {
    const { stdout } = await run(
      'gh',
      [
        'release',
        'verify',
        tag,
        '--repo',
        `github.com/${repository}`,
        '--format',
        'json'
      ],
      {
        env: {
          ...process.env,
          ...(token && { GH_TOKEN: token }),
          GH_PROMPT_DISABLED: '1'
        },
        timeout: 60000,
        maxBuffer: 8 * 1024 * 1024
      }
    )
    return releaseDigests(stdout, tag)
  } catch (error) {
    // An installed CLI rejecting an attestation is final.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return statementDigests(await verifyWithApi(tag, token), tag)
    }
    throw new Error(
      `Cannot verify GitHub release ${tag}. Check that gh supports release verify and the token can read the release.`,
      { cause: error }
    )
  }
}

export async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(file, { highWaterMark: 1024 * 1024 })
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

export function checkDigest(
  digests: Map<string, string>,
  name: string,
  digest: string
) {
  if (digests.get(name) !== digest) {
    throw new Error(
      `Archive ${name} does not match the signed release attestation`
    )
  }
}
