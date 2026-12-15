import { join } from 'node:path'

// Portable invocation. The native parity test checks each phase. Build an
// argv vector, never a shell command. Only the planning flags may differ.
export function rhunCommand(
  phase: string,
  work: string,
  options: string[]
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
    ...options
  ]
  if (phase === 'events') args.push('--events=jsonl')
  if (phase === 'plan') args.push('--plan', '--json')
  return args
}
