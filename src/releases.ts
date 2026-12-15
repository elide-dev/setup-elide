import { withSpan } from './telemetry'
import * as core from '@actions/core'
import { Octokit } from 'octokit'
import * as toolCache from '@actions/tool-cache'
import * as github from '@actions/github'
import type { ElideSetupActionOptions } from './options'
import { which } from '@actions/io'
import { cachedRelease, installArchives, installed, unpack } from './archives'

const downloadBase = 'https://elide.zip'

const GITHUB_API_VERSION = '2026-03-10'

const GITHUB_DEFAULT_HEADERS = {
  'X-GitHub-Api-Version': GITHUB_API_VERSION
}

// Matches tags like "nightly-20260328" or "nightly-2026-03-28"
const NIGHTLY_TAG_RE = /^nightly-(.+)$/

// Matches tags with semver build metadata, like "1.4.0+20260707". Requires a
// semver-shaped prefix (major.minor.patch, optional prerelease) and a build
// segment made of valid semver identifiers (dot-separated alphanumerics/
// hyphens), so arbitrary "+"-containing strings (fork tags, typos, or a
// build segment with e.g. an underscore) don't get treated as nightly
// build-metadata tags — toSemverCacheKey's `-build.<segment>` substitution
// must itself always be a semver-cleanable string.
const BUILD_META_TAG_RE =
  /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)$/

/**
 * Convert a release tag to a valid semver string for use with @actions/tool-cache.
 *
 * tool-cache's `find()` calls `semver.clean()` on the version, which returns null
 * for non-semver strings like "nightly-20260328". This causes cache lookups to
 * silently fail (never hit, never store correctly).
 *
 * We use prerelease (not build metadata with +) because semver.clean strips
 * build metadata, making it useless for cache key matching.
 *
 * Mapping:
 *   "1.0.0"              → "1.0.0"                    (already semver)
 *   "1.0.0-beta10"       → "1.0.0-beta10"             (valid semver prerelease)
 *   "1.4.0+20260707"     → "1.4.0-build.20260707"     (build metadata → prerelease)
 *   "nightly-20260328"   → "0.0.0-nightly.20260328"
 */
export function toSemverCacheKey(tag: string): string {
  const nightlyMatch = tag.match(NIGHTLY_TAG_RE)
  if (nightlyMatch) {
    // Use prerelease segment so semver.clean preserves it
    const datePart = nightlyMatch[1].replaceAll('-', '')
    return `0.0.0-nightly.${datePart}`
  }
  const buildMetaMatch = tag.match(BUILD_META_TAG_RE)
  if (buildMetaMatch) {
    // semver.clean strips +build metadata; convert to prerelease so it's preserved
    return `${buildMetaMatch[1]}-build.${buildMetaMatch[2]}`
  }
  return tag
}

/**
 * A single downloadable asset attached to a GitHub release.
 */
export type ReleaseAsset = {
  // Asset file name, e.g. "elide.linux-amd64.tgz".
  name: string

  // Direct download URL for the asset (GitHub's `browser_download_url`).
  url: string
  size?: number
}

/**
 * Version info resolved for a release of Elide.
 */
export type ElideVersionInfo = {
  // Name of the release, if available.
  name?: string

  // String identifying the version tag.
  tag_name: string

  // Whether this version is resolved (`false`) or user-provided (`true`).
  userProvided: boolean

  // GitHub reports whether a release is immutable and lists the available assets.
  immutable?: boolean
  assets?: ReleaseAsset[]
}

/**
 * Release archive type.
 */
export enum ArchiveType {
  // Release is compressed with `gzip`.
  GZIP = 'gzip',

  // Release is compressed as a tarball with `xz`.
  TXZ = 'txz',

  // Release is compressed with `zip`.
  ZIP = 'zip'
}

/**
 * Information about an Elide release.
 */
export type ElideRelease = {
  // Resolved version, from fetching the latest version, or from the user's provided version.
  version: ElideVersionInfo

  // Path to the installed binary.
  elidePath: string

  // Path to Elide's home.
  elideHome: string

  // Path to Elide's bin folder.
  elideBin: string

  // Whether all archives were checked against the signed release statement.
  verified?: boolean
  // Whether the bundled native driver ran Rhun or extracted the base runtime.
  native?: boolean
  // Whether this release was served from the tool cache.
  cached?: boolean

  // Deferred cleanup or after-action method.
  deferred?: () => Promise<void>
}

/**
 * Enumerates operating systems recognized by the action; presence in this enum does not
 * guarantee support.
 */
export enum ElideOS {
  // Darwin/macOS.
  MACOS = 'darwin',

  // Linux.
  LINUX = 'linux',

  // Windows.
  WINDOWS = 'windows'
}

/**
 * Enumerates architectures recognized by the action; presence in this enum does not
 * guarantee support.
 */
export enum ElideArch {
  // AMD64 and x86_64.
  AMD64 = 'amd64',

  // ARM64 and aarch64.
  ARM64 = 'aarch64'
}

/**
 * Describes downloaded and cached tool info.
 */
export interface DownloadedToolInfo {
  url: URL
  tarballPath: string
  archiveType: ArchiveType
}

/**
 * Map the internal OS token to the CDN platform tag.
 * The elide.zip CDN expects "macos" (not "darwin").
 */
export function cdnOs(os: string): string {
  return os === 'darwin' ? 'macos' : os
}

/**
 * Map the internal arch token to the CDN platform tag.
 * The elide.zip CDN expects "arm64" (not "aarch64").
 */
export function cdnArch(arch: string): string {
  return arch === 'aarch64' ? 'arm64' : arch
}

/**
 * Build a CDN asset URL for an Elide release artifact.
 * Appends `?source=gha` for analytics tracking.
 *
 * @param options Effective options (uses channel, version, os, arch).
 * @param ext File extension (e.g. 'tgz', 'txz', 'zip', 'msi', 'pkg', 'rpm').
 * @return Full CDN URL.
 */
export function buildCdnAssetUrl(
  options: ElideSetupActionOptions,
  ext: string
): URL {
  const channel = options.channel
  const revision = options.version === 'latest' ? 'latest' : options.version
  const os = cdnOs(options.os)
  const arch = cdnArch(options.arch)
  return new URL(
    `${downloadBase}/artifacts/${channel}/${revision}/elide.${os}-${arch}.${ext}?source=gha`
  )
}

/**
 * Find a release asset matching the current platform, if one is available.
 *
 * @param version Resolved version info (may or may not carry `assets`).
 * @param options Effective options (uses os, arch).
 * @param ext File extension to match (e.g. 'tgz', 'txz', 'zip').
 * @return The asset's download URL, or `null` if none matched.
 */
function findAssetUrl(
  version: ElideVersionInfo,
  options: ElideSetupActionOptions,
  ext: string
): string | null {
  if (!version.assets || version.assets.length === 0) {
    return null
  }
  const os = cdnOs(options.os)
  const arch = cdnArch(options.arch)
  const assetName = `elide.${os}-${arch}.${ext}`
  return version.assets.find(a => a.name === assetName)?.url ?? null
}

/**
 * Build a download URL for an Elide release archive.
 * Selects the best archive format based on local tool availability.
 * If `version` carries release assets with a match for the current platform
 * (resolved via {@link resolveVersionByTag} for nightly/build-metadata tags),
 * that asset's URL is preferred over the CDN URL.
 *
 * @param options Effective options.
 * @param version Resolved version info; may carry release assets to prefer.
 * @return URL and archive type to use.
 */
export async function buildDownloadUrl(
  options: ElideSetupActionOptions,
  version?: ElideVersionInfo
): Promise<{ url: URL; archiveType: ArchiveType }> {
  const hasXz = options.compression !== 'gzip' && (await which('xz'))

  // Legacy releases may only publish one format. Prefer a matching asset
  // over a CDN fallback when the runner can unpack it.
  const candidates: { ext: string; archiveType: ArchiveType }[] =
    options.os === ElideOS.WINDOWS
      ? [{ ext: 'zip', archiveType: ArchiveType.ZIP }]
      : hasXz
        ? [
            { ext: 'txz', archiveType: ArchiveType.TXZ },
            { ext: 'tgz', archiveType: ArchiveType.GZIP }
          ]
        : [{ ext: 'tgz', archiveType: ArchiveType.GZIP }]

  if (version) {
    for (const candidate of candidates) {
      const assetUrl = findAssetUrl(version, options, candidate.ext)
      if (assetUrl) {
        core.debug(`Using GitHub release asset for download: ${assetUrl}`)
        return { archiveType: candidate.archiveType, url: new URL(assetUrl) }
      }
    }
  }

  const { ext, archiveType } = candidates[0]
  return {
    archiveType,
    url: buildCdnAssetUrl(options, ext)
  }
}

type GitHubRelease = {
  tag_name: string
  name?: string | null
  immutable?: boolean
  assets?: { name: string; browser_download_url: string; size?: number }[]
}

function releaseInfo(
  data: GitHubRelease,
  userProvided: boolean
): ElideVersionInfo {
  return {
    tag_name: data.tag_name,
    name: data.name || undefined,
    userProvided,
    immutable: data.immutable,
    assets: data.assets?.map(asset => ({
      name: asset.name,
      url: asset.browser_download_url,
      size: asset.size
    }))
  }
}

const MAX_RETRIES = 3
const RETRY_DELAY_MS = 1000

/**
 * Fetch the latest Elide release from GitHub, with retry on transient failures.
 *
 * @param token GitHub token active for this workflow step.
 */
export async function resolveLatestVersion(
  token?: string,
  channel: ElideSetupActionOptions['channel'] = 'release'
): Promise<ElideVersionInfo> {
  if (!token) {
    core.warning(
      'No GitHub token provided. API requests may be rate-limited. ' +
        'Set the `token` input or ensure GITHUB_TOKEN is available.'
    )
  }
  const octokit = token ? github.getOctokit(token) : new Octokit({})

  let lastError: Error | undefined
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const params = {
        owner: 'elide-dev',
        repo: 'elide',
        headers: GITHUB_DEFAULT_HEADERS
      }
      if (channel === 'release') {
        const latest = await octokit.request(
          'GET /repos/{owner}/{repo}/releases/latest',
          params
        )
        return releaseInfo(latest.data, !!token)
      }
      // GitHub's latest endpoint only describes the stable channel.
      const releases = await octokit.request(
        'GET /repos/{owner}/{repo}/releases',
        { ...params, per_page: 30 }
      )
      const latest = releases.data.find(r => {
        if (r.draft) return false
        const nightly =
          NIGHTLY_TAG_RE.test(r.tag_name) || BUILD_META_TAG_RE.test(r.tag_name)
        return channel === 'nightly' ? nightly : !nightly && r.prerelease
      })
      if (!latest)
        throw new Error(
          `No recent ${channel} release found. Specify an exact version.`
        )
      return releaseInfo(latest, !!token)
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      const isRateLimit =
        lastError.message.includes('rate limit') ||
        lastError.message.includes('quota exhausted') ||
        lastError.message.includes('403') ||
        lastError.message.includes('429')

      if (attempt < MAX_RETRIES) {
        const delay = RETRY_DELAY_MS * attempt
        core.warning(
          `GitHub API request failed (attempt ${attempt}/${MAX_RETRIES}): ${lastError.message}. Retrying in ${delay}ms...`
        )
        await new Promise(resolve => setTimeout(resolve, delay))
      } else if (isRateLimit) {
        core.error(
          'GitHub API rate limit exhausted. Provide a token via the `token` input to increase the limit.',
          { title: 'Rate Limited' }
        )
      }
    }
  }

  throw lastError!
}

// A missing tag can still be a legacy CDN release. During verification,
// transient failures must not be mistaken for an absent release.
export async function resolveVersionByTag(
  tag: string,
  token?: string,
  failOnError = false
): Promise<ElideVersionInfo> {
  if (!token) {
    core.warning(
      'No GitHub token provided. API requests may be rate-limited. ' +
        'Set the `token` input or ensure GITHUB_TOKEN is available.'
    )
  }
  const octokit = token ? github.getOctokit(token) : new Octokit({})

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const release = await octokit.request(
        'GET /repos/{owner}/{repo}/releases/tags/{tag}',
        {
          owner: 'elide-dev',
          repo: 'elide',
          tag,
          headers: GITHUB_DEFAULT_HEADERS
        }
      )

      return releaseInfo(release.data, true)
    } catch (err) {
      const lastError = err instanceof Error ? err : new Error(String(err))
      const status = (err as { status?: number } | undefined)?.status
      const isNotFound =
        status === 404 || lastError.message.includes('Not Found')

      if (isNotFound) {
        core.debug(
          `No release found for tag '${tag}' via GitHub API; falling back to CDN. (${lastError.message})`
        )
        break
      }

      if (attempt < MAX_RETRIES) {
        const delay = RETRY_DELAY_MS * attempt
        core.warning(
          `GitHub API request failed (attempt ${attempt}/${MAX_RETRIES}): ${lastError.message}. Retrying in ${delay}ms...`
        )
        await new Promise(resolve => setTimeout(resolve, delay))
      } else {
        if (failOnError) throw lastError
        core.warning(
          `Exhausted retries resolving tag '${tag}' via GitHub API; falling back to CDN. (${lastError.message})`,
          { title: 'GitHub API Resolution Failed' }
        )
      }
    }
  }

  return { tag_name: tag, userProvided: true }
}

// Older CDN-only releases have no GitHub release attestation. Never use
// these cache entries for a verified install or an overlay.
async function downloadLegacy(
  options: ElideSetupActionOptions,
  version: ElideVersionInfo
) {
  const tool = `elide-${options.channel}`
  const key = toSemverCacheKey(version.tag_name)
  const cache =
    !options.no_cache && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[\w.-]+)?$/.test(key)
  let home =
    cache && !options.force ? toolCache.find(tool, key, options.arch) : ''
  const cached = !!home
  if (home) {
    core.info(`Using cached copy of Elide at version ${version.tag_name}`)
  } else {
    const { url, archiveType } = await buildDownloadUrl(options, version)
    const file = await withSpan('download', () =>
      toolCache.downloadTool(url.toString())
    )
    home = await unpack(file, options.install_path, archiveType)
    if (cache) home = await toolCache.cacheDir(home, tool, key, options.arch)
  }
  return installed(options, version, home, false, cached)
}

async function customRelease(
  options: ElideSetupActionOptions,
  url: string
): Promise<ElideRelease> {
  const file = await withSpan('download', () => toolCache.downloadTool(url))
  const ext = new URL(url).pathname.split('.').pop() || 'tgz'
  const home = await unpack(file, options.install_path, ext)
  return installed(
    options,
    { tag_name: options.version_tag || 'latest', userProvided: true },
    home,
    false,
    false
  )
}

// Shared only by the two attempts within one action invocation.
export type ReleaseSelection = {
  version?: ElideVersionInfo
  attestation?: { tag: string; digests: Map<string, string> }
}

export async function downloadRelease(
  options: ElideSetupActionOptions,
  selection: ReleaseSelection = {}
): Promise<ElideRelease> {
  if (options.custom_url) {
    if (options.components.length || options.verify === 'true')
      throw new Error(
        'Custom URLs do not support components or required verification'
      )
    return customRelease(options, options.custom_url)
  }

  const pin = options.version
  const exact = NIGHTLY_TAG_RE.test(pin) || BUILD_META_TAG_RE.test(pin)
  const semver = /^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(pin)
  const needsRelease =
    options.verify === 'true' || options.components.length > 0
  const lookup =
    exact ||
    needsRelease ||
    (semver && options.channel === 'release' && options.verify !== 'false')
  let version: ElideVersionInfo = { tag_name: pin, userProvided: true }

  if (selection.version?.tag_name === pin && selection.version.immutable) {
    version = selection.version
  } else if (pin === 'latest') {
    version = await withSpan('resolve', () =>
      resolveLatestVersion(options.token, options.channel)
    )
  } else if (lookup) {
    const tag = semver && !pin.startsWith('v') ? `v${pin}` : pin
    const hit = cachedRelease(options, tag, options.verify !== 'false')
    if (hit) return hit
    version = await withSpan('resolve', () =>
      resolveVersionByTag(tag, options.token, options.verify !== 'false')
    )
    if (!version.assets && tag !== pin) {
      version = await withSpan('resolve', () =>
        resolveVersionByTag(pin, options.token, options.verify !== 'false')
      )
    }
    if (
      version.assets &&
      version.tag_name !== tag &&
      version.tag_name !== pin
    ) {
      throw new Error('GitHub returned a different release tag')
    }
  }

  // Lock an automatic retry to the selected release even if latest moves.
  selection.version = version
  const verify = options.verify !== 'false' && version.immutable === true
  if (options.verify === 'true' && !verify) {
    throw new Error(
      `No immutable GitHub release for ${version.tag_name}. Cannot verify the requested archives.`
    )
  }
  if (options.verify === 'auto' && !verify) {
    core.warning(
      'This archive has no immutable release attestation. Set verify: true to require one.'
    )
  }
  if (version.immutable || options.components.length) {
    const hit = cachedRelease(options, version.tag_name, verify)
    if (hit) return hit
    return installArchives(options, version, verify, selection)
  }
  return downloadLegacy(options, version)
}
