import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { promisify } from 'node:util'
import { repository, verifyWithApi } from './sigstore'
import type { ReleaseVerifier } from './options'

const run = promisify(execFile)

type Subject = { name?: string; digest?: { sha256?: string } }

// Only consume the verified statement, never the unverified bundle payload.
export function releaseDigests(json: string, tag: string): Map<string, string> {
  let statement
  try {
    statement = JSON.parse(json)?.verificationResult?.statement
  } catch {
    throw new Error('Invalid JSON from gh release verify')
  }
  return statementDigests(statement, tag)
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
export async function verifyRelease(
  tag: string,
  token?: string,
  verifier: ReleaseVerifier = 'auto'
) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(tag)) {
    throw new Error('Invalid release tag')
  }
  const viaApi = async () =>
    statementDigests(await verifyWithApi(tag, token), tag)
  if (verifier === 'api') return viaApi()

  let output: string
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
          GH_NO_UPDATE_NOTIFIER: '1',
          GH_PROMPT_DISABLED: '1'
        },
        timeout: 60000,
        maxBuffer: 8 * 1024 * 1024
      }
    )
    output = stdout
  } catch (error) {
    const { code, stderr = '' } = error as NodeJS.ErrnoException & {
      stderr?: string
    }
    // Older gh versions parse --format before reporting the missing verify command.
    // Never retry a rejected signature, an authentication failure or malformed output.
    if (
      code === 'ENOENT' ||
      /^(?:unknown flag: --format|unknown command "verify" for "gh release")(?:\r?\n|$)/.test(
        stderr
      )
    ) {
      return viaApi()
    }
    // CLI diagnostics can contain signed download URLs. Only surface fixed hints.
    const reason = /HTTP (?:401|403)|authentication required/i.test(stderr)
      ? 'GitHub denied access. Check the token and API rate limits.'
      : /timeout|dial tcp|no such host|x509:/i.test(stderr)
        ? 'Check network access to the GitHub CLI verification endpoints.'
        : 'gh release verify failed. Run the command on the runner to inspect the failure.'
    throw new Error(`Cannot verify GitHub release ${tag}. ${reason}`, {
      cause: error
    })
  }
  return releaseDigests(output, tag)
}

export async function sha256(
  file: string,
  prefixBytes?: number
): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(file, {
    highWaterMark: 1024 * 1024,
    end: prefixBytes === undefined ? undefined : prefixBytes - 1
  })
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
