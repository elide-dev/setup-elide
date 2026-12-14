import { join } from 'node:path'

// Portable invocation. The native parity test checks each phase. Build an
// argv vector, never a shell command. Only the planning flags may differ.
export function rhunCommand(
  phase: string,
  work: string,
  paths: string[]
): string[] {
  if (phase === 'verify') {
    return [join(work, 'rhun.exe'), '--verify', 'release.gpg', 'installer.exe']
  }
  const args = [
    join(work, 'installer.exe'),
    '--noninteractive',
    '--no-banner',
    '--no-path',
    '--no-telemetry',
    '--install-dir=' + paths[0],
    '--archive',
    paths[1]
  ]
  for (let i = 2; i < paths.length; i += 2) {
    args.push('--with-' + paths[i] + '=' + paths[i + 1])
  }
  if (phase === 'events') args.push('--events=jsonl')
  if (phase === 'plan') {
    args.push('--plan')
    args.push('--json')
  }
  return args
}
