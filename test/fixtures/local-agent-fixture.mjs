import process from 'node:process'

const mode = process.argv[2]
if (mode === 'slow') {
  setTimeout(() => process.exit(0), 10_000)
} else if (mode === 'noisy') {
  process.stdout.write('x'.repeat(10_000))
} else if (mode === 'multibyte') {
  process.stdout.write('😀'.repeat(33))
  process.stderr.write('界'.repeat(50))
} else if (mode === 'invalid-utf8') {
  process.stdout.write(Buffer.alloc(101, 0xff))
} else if (mode === 'env') {
  process.stdout.write(process.env.LOFIBOT_FIXTURE_TOKEN ?? 'missing')
} else {
  process.stdout.write(JSON.stringify({
    args: process.argv.slice(2),
    cwd: process.cwd(),
  }))
}
