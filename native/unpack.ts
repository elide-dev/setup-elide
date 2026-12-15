// Compiled by scriptc. The action supplies a single argument vector shared
// with the portable driver. Only the two verified bootstrap files can run.
declare function unpackArchive(file: string): number
declare function pushArgument(value: string): number
declare function launchRhun(): number

const args = process.argv.slice(2)
if (args.length === 1 && args[0].startsWith('/')) {
  if (unpackArchive(args[0]) !== 0) process.exit(1)
} else {
  if (args.length < 2 || !args[1].startsWith('/')) process.exit(1)
  const phase = args[0]
  const work = args[1]
  const options = args.slice(2)
  if (phase === 'verify') {
    if (options.length !== 0) process.exit(1)
  } else {
    if (phase !== 'plan' && phase !== 'install' && phase !== 'events') process.exit(1)
    if (options.length < 1 || !options[0].startsWith('--install-dir=/')) process.exit(1)
    for (const option of options) {
      if (!option.startsWith('--')) process.exit(1)
    }
  }
  const command = phase === 'verify'
    ? [work + '/rhun.exe', '--verify', 'release.gpg', 'installer.exe']
    : [work + '/installer.exe', '--noninteractive', '--no-banner', '--no-path', '--no-telemetry']
  for (const option of options) command.push(option)
  if (phase === 'events') command.push('--events=jsonl')
  if (phase === 'plan') {
    command.push('--plan')
    command.push('--json')
  }
  for (const arg of command) {
    if (pushArgument(arg) !== 0) process.exit(1)
  }
  if (launchRhun() !== 0) process.exit(1)
}
