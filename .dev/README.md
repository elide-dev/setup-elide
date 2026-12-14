
# Development

Local development helpers for the `setup-elide` action.

## Prerequisites

- [Bun](https://bun.sh) (latest)
- [Node.js](https://nodejs.org) 24+
- [Docker](https://docs.docker.com/get-docker/) (for `test:docker`)

## Quick Reference

```bash
bun install              # install dependencies
bun run build            # format + bundle (dist/index.js)
bun run test             # run all unit tests (sequenced batches)
bun run test:ci          # same as test, but produces JUnit XML + merged lcov
bun run test:docker      # build + test in Docker container
bun run lint             # oxlint
bun run format:check     # biome format check
bun run format:write     # biome format + write
bun run all              # format + build + test
```

## Directory Layout

| Path | Purpose |
|---|---|
| `.dev/test-env.ts` | Preloaded by bun test to set `RUNNER_TEMP`, `RUNNER_TOOL_CACHE`, `ELIDE_HOME` |
| `.dev/tmp/` | Temp files created during test runs |
| `.dev/target/` | Simulated `ELIDE_HOME` for tests |
| `.dev/tool-cache/` | Simulated tool cache for tests |

## Test Batching

Tests run in sequenced batches because `bun:test`'s `mock.module()` creates
process-wide module replacements. Test files that mock the same module differently
must run in separate `bun test` invocations. The `test` script in `package.json`
handles this automatically.

## Architecture

See the [main README](../README.md) for user-facing documentation. Key source files:

| File | Role |
|---|---|
| `src/index.ts` | Entry point (calls `run()`) |
| `src/export.ts` | PostHog and OTLP/HTTP export |
| `src/main.ts` | Orchestrator: option parsing, installer routing, outputs, summary |
| `src/options.ts` | Option types, defaults, normalization, validation, input parsing |
| `src/releases.ts` | CDN URL building, archive download/extract, tool cache, GitHub API |
| `src/command.ts` | Elide CLI interaction (`elide info`, `elide --version`) |
| `src/platform.ts` | Platform detection (`isDebianLike`, `isRpmBased`) |
| `src/telemetry.ts` | GitHub-hosted runner policy, installation timings and OpenTelemetry spans |
| `src/install-apt.ts` | apt installer |
| `src/install-shell.ts` | bash/PowerShell install script runner |
| `src/install-msi.ts` | Windows MSI installer |
| `src/install-pkg.ts` | macOS PKG installer |
| `src/install-rpm.ts` | Linux RPM installer |

## Updating Rhun

The builder must match the stage embedded in the published Elide installer. [Rhun's signing guide](https://github.com/elide-dev/rhun/blob/0.8/docs/guide.md#sign-a-release) explains why the action verifies the bootstrap with an independently pinned builder and key before running it.

- `src/rhun-trust.json` pins the [0.8 builder](https://github.com/elide-dev/rhun/releases/tag/0.8), the previous 0.7 builder and the binary OpenPGP public key, encoded as base64. The key comes from [Elide's release key](https://github.com/elide-dev/runtime/blob/4144b61d1f6fc7411cc1807db7ad42289d36c26e/project/packaging/keys/gpg.pub) after `gpg --dearmor`. Review key changes separately from builder updates.
- When changing the builder, verify the release attestation against the expected source commit before updating the URL and SHA-256. For 0.8 the command is `gh attestation verify rhun.exe -R elide-dev/rhun --source-digest 226f62f89dcba8ac52d2ffaccc052d489d34740d --deny-self-hosted-runners`.
- Check that the signed descriptors for the Elide versions under test match the new builder. Run the hosted matrix including Python, the tool cache and restricted egress. Keep the action in charge of verification, telemetry and GitHub output.

The Elide 1.6.4 installer verified with builder 0.7 supplied the legacy stage pin. Its signed `elide.run` header specifies the SHA-256 of the first 4,686,047 bytes, ending at the ZIP local header for `elide.run`. Only an exact prefix match selects 0.7. All other images must pass verification with 0.8. Neither a matching prefix nor an installer-supplied digest authorizes execution. Verify the builder digest, stage and release signature every time.

On Linux AMD64, set `TEST_RHUN_BUILDER` to the absolute path of the executable builder and run `bun test __tests__/rhun-builder.test.ts`. This test uses an ephemeral OpenPGP identity, a temporary directory and tiny local ZIPs to exercise signed 0.8 installs while older Elide releases are being regenerated.
