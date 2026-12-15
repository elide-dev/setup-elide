// Compiled by scriptc. Only the pinned builder executes. Rhun authenticates
// the publisher and runs the signed descriptor under its current CI policy.
declare function unpackArchive(file: string): number
declare function pushArgument(value: string): number
declare function launchRhun(): number

const args = process.argv.slice(2)
if (args.length === 1 && args[0].startsWith('/')) {
  if (unpackArchive(args[0]) !== 0) process.exit(1)
} else {
  if (args.length < 4 || args[0] !== 'run' || !args[1].startsWith('/')) process.exit(1)
  if (!args[2].startsWith('--install-dir=/') || !args[3].startsWith('--expect-release=elide-dev/elide@')) process.exit(1)
  const command = [args[1] + '/rhun.exe', '--run', 'release.gpg', 'installer.exe',
    '--trusted-stages', '0.7,0.8,0.9,0.10,current', '--current-policy', '--',
    '--strict-ci', '--require-release-attestation', '--github', '--events=jsonl-v2']
  for (const option of args.slice(2)) {
    if (!option.startsWith('--')) process.exit(1)
    command.push(option)
  }
  for (const arg of command) {
    if (pushArgument(arg) !== 0) process.exit(1)
  }
  if (launchRhun() !== 0) process.exit(1)
}
