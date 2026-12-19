
# GitHub Action: Setup Elide

[![Elide](https://elide.dev/shield)](https://elide.dev)
[![CI](https://github.com/elide-dev/setup-elide/actions/workflows/ci.yml/badge.svg)](https://github.com/elide-dev/setup-elide/actions)
[![codecov](https://codecov.io/gh/elide-dev/setup-elide/graph/badge.svg)](https://codecov.io/gh/elide-dev/setup-elide)
[![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-v1.4-ff69b4.svg)](.github/CODE_OF_CONDUCT.md)

This repository provides a [GitHub Action][0] to install the [Elide][1] runtime within your workflows.

## Quick Start

```yaml
- name: "Setup: Elide"
  uses: elide-dev/setup-elide@v4
```

This installs the latest release build of Elide and adds it to the `PATH`.

## Python and verified installs

To try the v5 prerelease, pin `elide-dev/setup-elide@v5.0.0-rc.11`. The `v4` tag still tracks the stable release.

```yaml
- uses: elide-dev/setup-elide@v5.0.0-rc.11
  with:
    version: '1.6.4'
    components: |
      python
    verify: 'true'

- run: elide run hello.py
```

The action downloads the base runtime and Python overlay concurrently from the same release. It verifies each archive before extracting it, applies the overlay and checks its platform and version marker. Omit `components` for the smaller base install.

`components` accepts one name per line or a comma-separated string. GitHub passes action inputs as strings, so use a YAML block scalar as shown above. Names are case-insensitive and duplicates are ignored. Currently `python` is the only supported component. Unknown names and missing overlays fail the install.

### Installer v2 and automatic fallback

RC10 uses [Rhun](https://github.com/elide-dev/rhun) (`installer: v2`) by default for release installs. On Linux AMD64, Linux ARM64 and macOS ARM64, a bundled [native driver](native/README.md) launches Rhun once. Windows and Intel Macs use the portable Node driver. Node handles GitHub inputs, release lookup, the installed runtime cache and outputs on every platform.

If v2 fails, the action automatically retries once with the verified v1 archive installer. Set `installer: v1` to bypass Rhun, or pin `elide-dev/setup-elide@v5.0.0-rc.2` to keep the previous defaults.

```yaml
- uses: elide-dev/setup-elide@v5.0.0-rc.11
  with:
    version: '1.6.4'
    components: python
    export_path: elide-only
```

Omit `components` for just the runtime. Rhun needs a signed Elide installer and an immutable GitHub release for your platform. Use `channel: release` and `compression: auto` to let Rhun select the format. Explicit `installer: v2` also supports `compression: gzip` or `xz`. When you omit `installer`, requesting gzip or xz still selects the direct archive installer for compatibility. Custom URLs, local installations, preview or nightly channels and `verify: 'false'` also select the direct archive path and are incompatible with explicit v2.

On a cold install, the action downloads the signed Elide installer and the pinned [Rhun 0.12 builder](https://github.com/elide-dev/rhun/releases/tag/0.12) in parallel. It checks the builder’s SHA-256. If the installer lacks an embedded GitHub release attestation, the action fetches the raw bundle from GitHub’s API. GitHub tokens stay in the action.

In one invocation, Rhun authenticates the installer with Elide’s release key, verifies the exact GitHub repository and tag, and checks each selected archive against the attestation. The builder accepts signed stages from 0.7 through 0.10 and the template embedded in 0.12. It applies its current strict CI policy to each. The 0.12 catalog labels its current template 0.11 but excludes the original 0.11 template. Installers built with the original 0.11 builder need a fresh signature and rebuild for v2. The default installer can still recover through verified v1. It checks archive origins and redirects, downloads the runtime and requested components, verifies their digests and unpacks them. Rhun prefers GitHub mirrors when listed. Elide 1.6.4 uses `dl.elide.dev`.

Rhun 0.12 starts large ZIP entries first and sizes ZIP output buffers according to available memory, up to 384 MiB across workers. For Zstandard releases with signed `chunks-sha256` metadata and at least two available workers, Rhun can start extracting verified 4 MiB chunks during the download. It publishes the installation only after the complete archive passes verification. The phase timings in the job summary can overlap. Use the total setup time for elapsed time.

Strict CI uses direct connections. A configured HTTPS or all-protocol proxy sends the install through the verified v1 retry. The retry keeps the selected version and components and independently verifies the release and archive bytes. Only the successful installer adds Elide to PATH. The `installer` output reports `v1` after recovery. If both attempts fail, the step fails.

**Installation details** shows Rhun’s per-archive download, verification and extraction times, plus overlay, staging, publication and cleanup. These operations can overlap. They also appear as child spans when telemetry is enabled. The action keeps raw installer output out of GitHub logs and telemetry.

Rhun runs without prompting, modifying shell profiles or sending its own telemetry. The action manages PATH, the job summary and [telemetry](#telemetry). The action caches completed v2 installations separately from v1. Rhun’s archive cache stays disabled. Pin a version to reuse verified installations without network requests.

### Release verification

- `auto` (default) requires verification for Rhun and its v1 retry. For direct archive installs it checks immutable GitHub release archives. A failed check rejects the archive. Legacy archives without immutable release metadata emit a warning. Existing binaries, custom URLs, package installers, and shell scripts do not get this check.
- `'true'` requires an immutable release from `elide-dev/elide`. It supports `archive`, `v1` and `v2` and rejects custom URLs and `version: local`. It bypasses existing binaries on `PATH`.
- `'false'` opts out of attestation verification.

Rhun verifies the GitHub release itself. For v1, including automatic retries, `verifier: auto` uses [`gh release verify`](https://cli.github.com/manual/gh_release_verify). If GitHub CLI is missing or lacks the required command or flag, the action uses its built-in verifier. Authentication errors, network failures, invalid signatures and malformed results reject the affected attempt.

Set `verifier: api` to use the built-in verifier directly on the archive path. It fetches the tag and release attestation from GitHub's API and uses Sigstore to check the signature, GitHub release signer, certificate chain and signed timestamp against bundled GitHub trust material. The `verify` input controls when verification is required.

Both paths check the signed release statement's repository, tag, and SHA-256 digest for each exact asset name before extraction. This authenticates release membership. It does not certify the build workflow or the contents of a previously populated runner cache.

### Restricting network access with `harden-runner`

For a verified GitHub release, use `verifier: api` to keep the download and verification requests to four hosts with the default installer. Direct archive installs can omit `dl.elide.dev:443`. This also works with the Python overlay. Set `verify: 'true'` to require verification and `telemetry: 'false'` to disable analytics and traces.

Put [Harden-Runner](https://github.com/step-security/harden-runner) first in the job. Start with `egress-policy: audit`, review what the **whole job** uses, then merge these entries into your allowlist before switching to `block`. Account separately for [runner communication](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#communication-requirements-for-github-hosted-runners), other actions, and commands you run after setup.

```yaml
steps:
  - uses: step-security/harden-runner@a0aec960f8e7f7f2a0335a089fb53d28a4bedeab # v2.24.0
    with:
      egress-policy: block
      allowed-endpoints: >-
        api.github.com:443
        github.com:443
        release-assets.githubusercontent.com:443
        dl.elide.dev:443

  - uses: elide-dev/setup-elide@v5.0.0-rc.11
    with:
      version: '1.6.4'
      verify: 'true'
      verifier: api
      telemetry: 'false'
```

| Endpoint | Purpose |
| --- | --- |
| `api.github.com:443` | Resolve release metadata, look up the tag and fetch the signed release attestation. Rhun or the v1 verifier checks the bundle locally. |
| `github.com:443` | Request the pinned Rhun builder, GitHub mirrors and v1 release archives. |
| `dl.elide.dev:443` | Download the signed installer and any archives served directly by Elide. |
| `release-assets.githubusercontent.com:443` | Download the archive bytes after GitHub redirects the request. |

Use YAML’s folded scalar (`>-`) so Harden-Runner receives a space-separated list. A verified tool-cache hit for an exact version skips these requests. Test the policy on a cold install, or use `no_cache: true` to exercise the download path.

Other configurations can require additional endpoints. Allow only the ones you use.

| When | Additional destinations |
| --- | --- |
| v1 or fallback using `verifier: auto` with a compatible GitHub CLI | `tuf-repo.github.com:443` for GitHub's Sigstore trust material and a GitHub-provided storage host for the attestation bundle. We observed `tmaproduction.blob.core.windows.net:443`. The host can vary, so audit your runner or use `verifier: api`. |
| [Telemetry](#telemetry) on GitHub-hosted runners | `w.elide.events:443` for install events and traces by default, or only your configured OTLP collector's host and port. Self-hosted runners skip both. |
| Legacy CDN archives, MSI, PKG or RPM | `elide.zip:443` for packages and any redirect targets. Package managers may also contact configured repositories. |
| APT | `keys.elide.dev:443` for the signing key, `dl.elide.dev:443` for the package repository and the runner's configured APT mirrors for index updates and dependencies. |
| Optional archive cache | With `cache: true`, the runner’s `ACTIONS_RESULTS_URL` (normally `results-receiver.actions.githubusercontent.com:443`) for cache lookup and reservation, and `*.blob.core.windows.net:443` for compressed bytes. |
| Shell installer | `dl.elide.dev:443` for the script. Depending on platform and release, the script can use GitHub release hosts, `dist.elide.zip:443` or `elide.zip:443` for downloads. Audit the script's requests before enforcing a policy. |
| `custom_url` | Your download host and port plus any redirect destinations. |

## Usage Examples

**Install a specific version**
```yaml
- name: "Setup: Elide"
  uses: elide-dev/setup-elide@v4
  with:
    version: 1.0.0
    channel: release
```

**Install via apt on Debian/Ubuntu**
```yaml
- name: "Setup: Elide"
  uses: elide-dev/setup-elide@v4
  with:
    installer: apt
```

**Install via shell script (uses GitHub Releases for faster downloads in GHA)**
```yaml
- name: "Setup: Elide"
  uses: elide-dev/setup-elide@v4
  with:
    installer: shell
```

**Install via PKG on macOS**
```yaml
- name: "Setup: Elide"
  uses: elide-dev/setup-elide@v4
  with:
    installer: pkg
```

**Install without adding to PATH**
```yaml
- name: "Setup: Elide"
  uses: elide-dev/setup-elide@v4
  with:
    export_path: false
```

**Use outputs in subsequent steps**
```yaml
- name: "Setup: Elide"
  id: setup-elide
  uses: elide-dev/setup-elide@v4

- name: "Check"
  run: |
    echo "Installed: ${{ steps.setup-elide.outputs.version }}"
    echo "Path: ${{ steps.setup-elide.outputs.path }}"
    echo "Cached: ${{ steps.setup-elide.outputs.cached }}"
    echo "Installer: ${{ steps.setup-elide.outputs.installer }}"
```

## Inputs

| Input | Type | Default | Description |
|---|---|---|---|
| `version` | `string` | `latest` | Version to install, or `latest` for the newest release |
| `channel` | `string` | `release` | Release channel: `nightly`, `preview`, or `release` |
| `components` | `string` | _(none)_ | Optional archive components, separated by commas or newlines |
| `compression` | `string` | `auto` | Preferred Unix archive format, `auto`, `gzip`, or `xz` |
| `verify` | `string` | `auto` | GitHub release attestation policy, `auto`, `true`, or `false` |
| `verifier` | `string` | `auto` | For v1 and fallback, prefer GitHub CLI (`auto`) or use the built-in Sigstore verifier (`api`) |
| `installer` | `string` | `v2` | Installation method (see [Installers](#installers) below) |
| `os` | `string` | _(auto)_ | Target OS override |
| `arch` | `string` | _(auto)_ | Target architecture override |
| `install_path` | `string` | _(automatic)_ | Custom directory for extraction. Use an empty directory for GitHub release archives. |
| `force` | `boolean` | `false` | Force installation even if Elide is already installed |
| `export_path` | `true`, `false`, `elide-only` | `true` | Use `elide-only` on Unix to expose just `elide` without shadowing host tools like `cc`. Windows keeps the full bin directory when enabled. |
| `cache` | `boolean` | `false` | Reuse verified release archives across GitHub-hosted jobs with v2 |
| `no_cache` | `boolean` | `false` | Disable both the tool cache and the cross-job archive cache |
| `telemetry` | `boolean` | `true` | Enable [installation telemetry](#telemetry) on GitHub-hosted runners |
| `token` | `string` | `${{ github.token }}` | GitHub token for API requests |
| `custom_url` | `string` | | Custom download URL (overrides all other download logic) |
| `version_tag` | `string` | | Version tag to use with a custom download URL |

## Outputs

| Output | Description |
|---|---|
| `path` | Path to the installed Elide binary |
| `verified` | `true` for a verified download or a hit in its separate runner cache |
| `components` | JSON array of requested components installed by the action, for example `["python"]` |
| `version` | Installed version string |
| `archive-cache-hit` | `true` when Rhun read every selected archive from the cross-job cache |
| `cached` | `true` if the installation was served from the tool cache |
| `native` | `true` when this step ran Rhun or extracted the base runtime with the bundled native driver. Cache hits report `false` |
| `installer` | The effective installer method that was used |

## Reuse archives across jobs

Set `cache: true` to share compressed release archives between GitHub-hosted
jobs using v2. The first job pays for an upload. Subsequent jobs still fetch
the pinned builder and signed installer, verify release provenance, hash the
restored bytes and unpack into private staging. Use the job summary to compare
restore and save times with a direct download before enabling this by default.
A fast CDN can beat a cache restore.

The key includes the release tag, platform, components, compression choice,
builder pin and verification policy. Only compressed archive data and digest
names enter the cache. Installed executables, credentials and installer files
stay out of it. A cache failure falls back to a direct verified install.
`force: true` or `no_cache: true` bypasses both caches. The `cached` output
continues to describe the local tool cache.

## Installers

The `installer` input controls how Elide is installed. The v5 default (`v2`) requires an immutable release. Use `archive` with `verify: auto` for legacy CDN releases.

| Installer | Platforms | Description |
|---|---|---|
| `archive` | All | Download and extract a `.tgz`/`.txz`/`.zip` archive |
| `v1` | All | Select the archive installer directly, bypassing Rhun |
| `v2` | All | Default for releases. [Rhun with automatic v1 fallback](#installer-v2-and-automatic-fallback). The earlier `rhun` input remains an alias. |
| `shell` | All | Run the official install script (`install.sh` or `install.ps1`) |
| `apt` | Linux (Debian/Ubuntu) | Install via the Elide apt repository |
| `rpm` | Linux (RHEL/Fedora) | Install via `.rpm` package |
| `pkg` | macOS | Install via `.pkg` installer |
| `msi` | Windows | Install via `.msi` installer |

If you choose an installer that doesn't match your platform (e.g., `msi` on Linux), the action will warn and fall back to `archive`.

## Supported Platforms

| Platform | Architectures |
|---|---|
| Linux | `amd64`, `aarch64` |
| macOS | `amd64`, `aarch64` |
| Windows | `amd64` |

**OS aliases:** `darwin`, `mac`, `macos`, `windows`, `win`, `win32`, `linux`
**Arch aliases:** `amd64`, `x64`, `x86_64`, `aarch64`, `arm64`

## Faster cold installs

With `installer: v2` and `compression: auto`, Rhun picks a format for each archive from the signed installer. Rhun 0.12 considers Zstd, ZIP, gzip and xz using the published sizes, runner CPU and estimated bandwidth. The action supplies a 1 Gbps estimate on GitHub-hosted runners and 100 Mbps elsewhere. With fewer than eight workers, Rhun favors Zstd, gzip or ZIP when their estimated install time is within 15% of the fastest option. On slower connections it can still choose xz. Rhun includes its own decoders and skips the speed probe.

For a specific compression choice, set both `installer: v2` and `compression: gzip` or `compression: xz`. A cache hit reuses the verified installation regardless of compression.

With `installer: v1` or `archive`, `compression: auto` prefers gzip on Linux and macOS. On Linux AMD64, Linux ARM64 and Apple silicon, the action uses a [bundled native helper](native/README.md) to extract verified gzip runtimes into a private staging directory. The helper needs no extra downloads. If it cannot run, the action discards partial output and retries with system tar using the same verified archive. Custom paths, unverified downloads and component overlays use the standard extractor. Windows uses ZIP with v1. On slower connections, try `compression: xz` to download fewer bytes. Elide 1.6.4 for Linux AMD64 is 472 MB as xz and 670 MB as gzip.

```yaml
- uses: elide-dev/setup-elide@v5.0.0-rc.11
  with:
    version: '1.6.4'
    installer: v2
    compression: xz
```

With v1, Linux requests up to four xz threads based on available CPU and memory. It respects existing `XZ_DEFAULTS` settings. The action falls back to gzip when xz is unavailable and a gzip asset exists. Both formats use the same verification policy and share the installed runtime cache. Custom URLs choose the format by filename.

## Caching

Pin a version for the fastest repeat install. A cached immutable release can be reused on the same runner without a GitHub API call. `latest` checks which release is current first. The cache separates release tags, channels, platforms, components, and verification status. New GitHub release installs move into the runner tool cache without a full directory copy.

Cache hits trust the local runner. Only share the cache with trusted jobs. Set `no_cache: true` to skip cache reads and writes, or `force: true` to bypass an existing installation. An explicit custom install directory bypasses the release cache.

## Telemetry

On GitHub-hosted runners, `telemetry: 'true'` is the default. Self-hosted runners, unrecognized runners and local runs send nothing, including to custom collectors. Set `telemetry: 'false'` to disable both analytics and traces for this action.

```yaml
- uses: elide-dev/setup-elide@v5.0.0-rc.11
  with:
    telemetry: 'false'
```

The action sends one `setup-elide.install` event and a matching OpenTelemetry trace to Elide's PostHog project through `https://w.elide.events`. Each invocation has a random ID. Person profiles and GeoIP enrichment are disabled.

- Both the event and the root span include the bundled release (`action_version`), the full action commit (`action_sha`) when available, and the pinned builder version (`rhun_version`) when Rhun runs. `action_ref` records full SHA pins and version tags only. Git source archives expand `dist/revision.txt` at the action commit and release archives include the same file. If a local checkout lacks that metadata and a full action pin, the SHA is omitted. The caller’s commit and branch names are never used.
- The event records the platform, installer, channel, runtime archive format for Rhun downloads or compression preference, Python selection, verification and cache status, outcome, failure stage and error category. Recovered v2 attempts record the fallback stage and category separately. It excludes actor names, paths, custom URLs, raw error messages, stack traces and tokens.
- Public organization repositories are identified by name when the GitHub event confirms their visibility and owner type. Other repository and owner names are hashed separately with SHA-256. These stable identifiers are pseudonymous and can be matched against known names.
- Timings include end-to-end setup, installation, release resolution, Rhun bootstrap, downloads, hashing, attestation, extraction and version checks when performed. The installation time includes downloads. For Rhun installs, the event also includes each archive’s format, source category, worker count, transfer mode, range count, retries and hashing time. Parallel downloads have separate spans and the event reports the longest transfer. Total time excludes telemetry export.

### Route traces to your own collector

Configure an OTLP/HTTP endpoint to receive traces exclusively. The action skips the PostHog event and sends no data to Elide in this mode.

```yaml
- uses: elide-dev/setup-elide@v5.0.0-rc.11
  env:
    OTEL_EXPORTER_OTLP_ENDPOINT: https://collector.example.org
    OTEL_EXPORTER_OTLP_HEADERS: ${{ secrets.OTLP_HEADERS }}
```

`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is used as provided. It overrides `OTEL_EXPORTER_OTLP_ENDPOINT`, which gets a `/v1/traces` suffix. Trace-specific `HEADERS`, `PROTOCOL` and `TIMEOUT` settings also take precedence over their general equivalents. Use comma-separated `key=value` headers with percent-encoded values. Supported protocols are `http/protobuf` (default) and `http/json`. Export times out after 750 ms by default, capped at 2 seconds for custom collectors. Invalid endpoints and unsupported protocols disable export. `OTEL_SDK_DISABLED=true`, `OTEL_TRACES_EXPORTER=none` and `DO_NOT_TRACK=1` also disable telemetry.

## GitHub Integration

Setup groups configuration, installation, and runtime checks into collapsible log sections. The job summary shows the installed version, components, cache status, verification, and elapsed time. Expand **🔍 Installation details** for the channel, platform, installer, executable path and per-stage timings. Timings are available even with telemetry disabled. Transfers and verification overlap, so their durations can add up to more than the elapsed time. Runner debug mode also runs `elide info`.

## What is Elide?

Elide is a new runtime and framework designed for the polyglot era. Mix and match languages including JavaScript, Python, Ruby, and JVM, with the ability to share objects between them. It's fast: Elide can execute Python at up to 3x the speed of CPython, Ruby at up to 22x vs. CRuby, and JavaScript at up to 75x the speed of Node.

- **Visit [elide.dev][1]**, our website, which runs on Elide
- **Watch the [launch video][2]** for demos, benchmarks, and a full feature tour
- **Join the devs on [Discord][3]**, we are always open to new ideas and feedback

## License

[MIT](.github/LICENSE)

[0]: https://github.com/features/actions
[1]: https://elide.dev
[2]: https://www.youtube.com/watch?v=Txl9ryfbCw4
[3]: https://elide.dev/discord
[4]: https://github.com/actions/toolkit/tree/main/packages/tool-cache
