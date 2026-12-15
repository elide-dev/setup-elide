import { join } from 'node:path'

// Keep the portable argument vector in sync with native/unpack.ts.
export function rhunCommand(work: string, options: string[]): string[] {
  return [
    join(work, 'rhun.exe'),
    '--run',
    'release.gpg',
    'installer.exe',
    '--trusted-stages',
    '0.7,0.8,0.9,0.10,current',
    '--current-policy',
    '--',
    '--strict-ci',
    '--require-release-attestation',
    '--github',
    '--events=jsonl-v2',
    ...options
  ]
}
