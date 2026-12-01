import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BACKENDS = new Set(['js', 'wasm', 'wasm-gc'])
const exampleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const command = args.shift() ?? 'build'

let target
const forwarded = []
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]
  if (arg === '--moonbit.target' || arg === '--moonbit-target') {
    const value = args[i + 1]
    if (!value || value.startsWith('-')) {
      console.error(`${arg} 需要取值：js | wasm-gc`)
      process.exit(1)
    }
    target = value
    i += 1
  } else if (arg.startsWith('--moonbit.target=') || arg.startsWith('--moonbit-target=')) {
    target = arg.slice(arg.indexOf('=') + 1)
  } else {
    forwarded.push(arg)
  }
}

// 也支持位置参数写法：node scripts/vite.mjs build wasm-gc
if (target === undefined && forwarded.length > 0 && BACKENDS.has(forwarded[0])) {
  target = forwarded.shift()
}

const backend = target ?? process.env.MOONC_BACKEND ?? 'js'
if (!BACKENDS.has(backend)) {
  console.error(`未知 backend "${backend}"，可选：js | wasm | wasm-gc`)
  process.exit(1)
}

const require = createRequire(import.meta.url)
const viteBin = path.join(
  path.dirname(require.resolve('vite/package.json')),
  'bin',
  'vite.js',
)

const child = spawn(process.execPath, [viteBin, command, ...forwarded], {
  cwd: exampleRoot,
  stdio: 'inherit',
  env: { ...process.env, MOONC_BACKEND: backend },
})

child.on('exit', (code) => process.exit(code ?? 1))
child.on('error', (error) => {
  console.error(error)
  process.exit(1)
})
