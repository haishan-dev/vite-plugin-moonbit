import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

const requested = process.argv[2] ?? 'wasm-gc'
const allowed = new Set(['js', 'wasm', 'wasm-gc'])
if (!allowed.has(requested)) {
  console.error(`未知后端 "${requested}"，可选：js | wasm | wasm-gc`)
  process.exit(1)
}
const backend = requested
const require = createRequire(import.meta.url)
const vitePkg = require.resolve('vite/package.json')
const viteBin = path.join(path.dirname(vitePkg), 'bin', 'vite.js')

const child = spawn(process.execPath, [viteBin, 'build'], {
  stdio: 'inherit',
  env: { ...process.env, MOONC_BACKEND: backend },
})

child.on('exit', (code) => process.exit(code ?? 1))
child.on('error', (error) => {
  console.error(error)
  process.exit(1)
})
