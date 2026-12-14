// Compiled with scriptc. The caller sets the working directory to a fresh
// staging tree and passes verified archives in runtime, overlay order.
declare function unpackArchive(file: string): number
const files = process.argv.slice(2)
if (!files.length) process.exit(1)
for (const file of files) {
  if (!file.startsWith('/') || unpackArchive(file) !== 0) process.exit(1)
}
