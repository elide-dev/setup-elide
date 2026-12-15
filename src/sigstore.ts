import { bundleFromJSON } from '@sigstore/bundle'
import { TrustedRoot } from '@sigstore/protobuf-specs'
import { toSignedEntity, toTrustMaterial, Verifier } from '@sigstore/verify'
import root from './github-trusted-root.json' with { type: 'json' }

// Refresh the pinned GitHub root after rotations using the TUF-verified output of
// gh attestation trusted-root | jq -c 'select(.certificateAuthorities[0].uri=="fulcio.githubapp.com")'
// GitHub's private Sigstore instance uses RFC 3161 timestamps instead of
// public transparency logs. Never accept trust material from the API response.
const releaseSigner = 'https://dotcom.releases.github.com'

function verifiedStatement(raw: unknown) {
  const bundle = bundleFromJSON(raw)
  if (
    bundle.content.$case !== 'dsseEnvelope' ||
    bundle.content.dsseEnvelope.payloadType !==
      'application/vnd.in-toto+json' ||
    bundle.content.dsseEnvelope.signatures.length !== 1 ||
    bundle.verificationMaterial.content.$case !== 'certificate' ||
    bundle.verificationMaterial.tlogEntries.length !== 0
  ) {
    throw new Error('Unexpected GitHub release bundle')
  }
  const verifier = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(root)), {
    ctlogThreshold: 0,
    tlogThreshold: 0,
    timestampThreshold: 1
  })
  const signer = verifier.verify(toSignedEntity(bundle))
  if (signer.identity?.subjectAlternativeName !== releaseSigner) {
    throw new Error('Unexpected GitHub release signer')
  }
  return JSON.parse(
    Buffer.from(bundle.content.dsseEnvelope.payload).toString('utf8')
  )
}

export const repository = 'elide-dev/elide'
const repositoryId = 506113888

async function lookup(
  tag: string,
  token: string | undefined,
  read: typeof verifiedStatement
) {
  const signal = AbortSignal.timeout(60000)
  async function get(path: string) {
    const response = await fetch(
      `https://api.github.com/repos/${repository}/${path}`,
      {
        signal,
        redirect: 'error',
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(token && { Authorization: `Bearer ${token}` })
        }
      }
    )
    if (!response.ok)
      throw new Error(`GitHub attestation API returned HTTP ${response.status}`)
    return response.json()
  }

  const ref = await get(`git/ref/tags%2F${encodeURIComponent(tag)}`)
  const sha = ref?.object?.sha
  if (
    ref?.ref !== `refs/tags/${tag}` ||
    typeof sha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(sha)
  ) {
    throw new Error('Invalid GitHub release ref')
  }
  const data = await get(
    `attestations/sha1:${sha}?per_page=100&predicate_type=release`
  )
  let match
  for (const record of data.attestations) {
    if (record.initiator !== 'github' || record.repository_id !== repositoryId)
      continue
    const statement = read(record.bundle)
    if (statement?.predicate?.tag !== tag) continue
    if (
      match ||
      statement._type !== 'https://in-toto.io/Statement/v1' ||
      statement.predicate.repositoryId !== String(repositoryId) ||
      !statement.subject?.some(
        (s: { name?: string; digest?: { sha1?: string } }) =>
          !s.name && s.digest?.sha1 === sha
      )
    ) {
      throw new Error('Invalid or ambiguous signed release ref')
    }
    match = { statement, bundle: record.bundle }
  }
  if (!match) throw new Error(`No signed GitHub release found for ${tag}`)
  return match
}

export async function verifyWithApi(tag: string, token?: string) {
  return (await lookup(tag, token, verifiedStatement)).statement
}

// Use the decoded payload only to route the raw proof to Rhun. The pinned
// builder must verify the signature, release identity and all selected assets.
export async function releaseBundle(
  tag: string,
  token?: string
): Promise<string> {
  const { bundle } = await lookup(tag, token, raw => {
    const { content } = bundleFromJSON(raw)
    if (content.$case !== 'dsseEnvelope')
      throw new Error('Unexpected GitHub release bundle')
    return JSON.parse(
      Buffer.from(content.dsseEnvelope.payload).toString('utf8')
    )
  })
  return JSON.stringify(bundle)
}
