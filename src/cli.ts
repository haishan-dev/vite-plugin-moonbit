#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const USAGE = `Usage:
  moonbit-vite test [--root <dir>] [moon test args...]

Description:
  test  Run moon test in the nearest directory containing moon.mod; all other args are forwarded as-is.`

const args = process.argv.slice(2)
const command = args.shift()

if (!command || command === '--help' || command === '-h') {
  console.log(USAGE)
  process.exit(command ? 0 : 1)
}

if (command !== 'test') {
  console.error(`Unknown command "${command}"\n\n${USAGE}`)
  process.exit(1)
}

let start = process.cwd()
const forwarded: string[] = []
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]
  if (arg === '--root') {
    const value = args[i + 1]
    if (!value) {
      console.error('--root requires a value')
      process.exit(1)
    }
    start = path.resolve(value)
    i += 1
  } else if (arg.startsWith('--root=')) {
    start = path.resolve(arg.slice('--root='.length))
  } else {
    forwarded.push(arg)
  }
}

const root = findMoonRoot(start)
if (!root) {
  console.error(`Could not find moon.mod (searched upward from ${start})`)
  process.exit(1)
}

const moonBin = process.env.MOON_BIN || 'moon'
const child = spawn(moonBin, ['test', ...forwarded], { cwd: root, stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 1))
child.on('error', (error) => {
  console.error(`Failed to run ${moonBin}: ${error.message}`)
  process.exit(1)
})

function findMoonRoot(from: string): string | null {
  let dir = path.resolve(from)
  for (;;) {
    if (fs.existsSync(path.join(dir, 'moon.mod'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}
