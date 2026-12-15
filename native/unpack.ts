// Compiled by scriptc. Node authenticates assets and checks the signed plan
// between the plan and install invocations. Only local paths cross this API.

declare function unpackArchive(file: string): number
declare function pushArgument(value: string): number
declare function launchRhun(): number

const args = process.argv.slice(2)
if (args.length === 1 && args[0].startsWith('/')) {
  if (unpackArchive(args[0]) !== 0) process.exit(1)
} else {
  if (args.length < 2 || !args[1].startsWith('/')) process.exit(1)
  const phase = args[0]
  const paths = args.slice(2)
  if (phase === 'verify') {
    if (paths.length !== 0) process.exit(1)
  } else {
    if (phase !== 'plan' && phase !== 'hosted-plan' && phase !== 'install' && phase !== 'events') process.exit(1)
    if (paths.length < 2 || paths.length % 2 !== 0) process.exit(1)
    if (!paths[0].startsWith('/') || !paths[1].startsWith('/')) process.exit(1)
    for (let i = 2; i < paths.length; i += 2) {
      if (paths[i] !== 'python' || !paths[i + 1].startsWith('/')) process.exit(1)
    }
  }
  const work = args[1]
  const command = phase === 'verify'
    ? [work + '/rhun.exe', '--verify', 'release.gpg', 'installer.exe']
    : [work + '/installer.exe', '--noninteractive', '--no-banner', '--no-path',
       '--no-telemetry', '--install-dir=' + paths[0], '--archive', paths[1]]
  for (let i = 2; i < paths.length; i += 2) {
    command.push('--with-' + paths[i] + '=' + paths[i + 1])
  }
  if (phase === 'events') command.push('--events=jsonl')
  if (phase === 'hosted-plan') command.push('--mbps=1000')
  if (phase === 'plan' || phase === 'hosted-plan') {
    command.push('--plan')
    command.push('--json')
  }
  for (const arg of command) {
    if (pushArgument(arg) !== 0) process.exit(1)
  }
  if (launchRhun() !== 0) process.exit(1)
}
