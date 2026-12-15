# Native Rhun driver and gzip extraction

The action checks the driver against its pinned SHA-256. The scriptc driver runs the pinned builder to verify the signed installer and asks Rhun for one installation plan. Node matches the planned assets to GitHub’s release attestation. The driver launches Rhun with the planned worker count, base digest and selection options. Rhun downloads and verifies the archives and installs the runtime and overlays. The driver passes literal arguments to `/bin/sh` and replaces itself using `execv`, preserving the parent timeout. The driver disables core dumps and sets `no_new_privs` on Linux. Windows, Intel Macs and hosts without a matching driver use the portable implementation in `src/rhun-command.ts`. A test compares both argument lists for every phase.

On a verified v1 gzip install with the default destination it checks the host helper against the SHA-256 embedded in the action, then runs it in an empty staging directory. Only the archive path is passed. The helper has no network dependency and receives no GitHub credentials. The standard extractor handles component overlays and retries from a clean directory if native extraction fails.

## Rebuild

On Linux x86-64, install Zig 0.15.2, LLVM 23 (including LLD), CMake, Ninja, jq, curl and GNU tar. Set `LLVM_ROOT` if LLVM is outside `/usr/lib/llvm-23`. From the repository root run

```sh
native/rebuild.sh
bun run build
bun run test
```

The build verifies pinned source archives, emits LLVM IR with scriptc 0.5.2 and compiles the IR, runtime, libarchive and zlib-ng with Clang and ThinLTO. Zig supplies target headers, Darwin stubs and Linux libc objects. The build disables unused CommonCrypto ZIP code and leaves conflicting string functions to libc.

Linux AMD64 keeps the x86-64 baseline and tunes for Haswell. zlib-ng selects supported vector instructions at runtime. Linux ARM64 uses a generic AArch64 target. Apple silicon targets M1 and macOS 13 or later. Linux helpers link statically. The macOS helper links only libSystem and uses an ad hoc signature.

Commit the three executable files and notices in `dist/native`, the pins in `src/native-hashes.json` and the rebuilt action together. CI checks the pins and requires a real native install on each target. The release workflow packages these exact helpers with the JavaScript bundle in the signed action archive.
