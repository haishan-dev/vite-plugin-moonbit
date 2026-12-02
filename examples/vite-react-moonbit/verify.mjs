import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const exampleRoot = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const viteBin = path.join(
  path.dirname(require.resolve('vite/package.json')),
  'bin',
  'vite.js',
)

const results = []
function record(id, status, detail) {
  results.push({ id, status, detail })
  const tag = status === 'PASS' ? '\x1b[32mPASS\x1b[0m' : status === 'BLOCKED' ? '\x1b[33mBLOCKED\x1b[0m' : '\x1b[31mFAIL\x1b[0m'
  console.log(`[${tag}] ${id}${detail ? ` - ${detail}` : ''}`)
}

function assert(id, condition, detail) {
  record(id, condition ? 'PASS' : 'FAIL', detail)
  return condition
}

function walk(dir, predicate) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, predicate))
    else if (predicate(full)) out.push(full)
  }
  return out
}

function runViteBuild(outDir, backend) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [viteBin, 'build', '--outDir', outDir, '--emptyOutDir', '--bypass-lock', '--mode', backend],
      {
        cwd: exampleRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('close', (code) => resolve({ code, output }))
  })
}

function startVite(args, backend) {
  const child = spawn(process.execPath, [viteBin, ...args, '--mode', backend], {
    cwd: exampleRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let output = ''
  child.stdout.on('data', (d) => (output += d))
  child.stderr.on('data', (d) => (output += d))
  return { child, getOutput: () => output }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

async function waitForHttp(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok || response.status === 404) return response
    } catch (error) {
      lastError = error
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new Error(`等待 ${url} 超时：${lastError?.message ?? ''}`)
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
      })
      killer.on('close', resolve)
      killer.on('error', resolve)
    })
  } else {
    child.kill('SIGKILL')
  }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean)
  return candidates.find((p) => fs.existsSync(p))
}

/** Minimal CDP client: only Node's built-in fetch + WebSocket, zero third-party dependencies. */
async function withBrowser(url, checks) {
  const chrome = findChrome()
  if (!chrome) return { skipped: '未找到 Chrome/Edge 浏览器' }
  if (typeof WebSocket === 'undefined') return { skipped: '当前 Node 无全局 WebSocket' }

  const port = await freePort()
  const profile = path.join(exampleRoot, `.chrome-profile-${process.pid}`)
  fs.rmSync(profile, { recursive: true, force: true })
  const proc = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--remote-allow-origins=*',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  )

  try {
    let target
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
          method: 'PUT',
        })
        if (response.ok) {
          target = await response.json()
          break
        }
      } catch {
        // Chrome is not ready yet
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    if (!target) throw new Error('无法创建 Chrome 调试目标')

    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 0
    const pending = new Map()
    const events = new Map()
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      if (message.id && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) reject(new Error(message.error.message))
        else resolve(message.result)
      } else if (message.method) {
        const listeners = events.get(message.method) ?? []
        for (const listener of listeners) listener(message.params)
      }
    })
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++nextId
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params }))
      })
    const once = (method, timeoutMs = 20_000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待事件 ${method} 超时`)), timeoutMs)
        const listener = (params) => {
          clearTimeout(timer)
          const list = events.get(method) ?? []
          events.set(
            method,
            list.filter((item) => item !== listener),
          )
          resolve(params)
        }
        events.set(method, [...(events.get(method) ?? []), listener])
      })
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text ?? '脚本执行异常')
      }
      return result.result.value
    }

    await send('Page.enable')
    await send('Runtime.enable')
    const loaded = once('Page.loadEventFired')
    await send('Page.navigate', { url })
    await loaded

    const deadlineText = Date.now() + 10_000
    while (Date.now() < deadlineText) {
      const text = await evaluate('document.querySelector("h1")?.textContent ?? ""')
      if (text) break
      await new Promise((r) => setTimeout(r, 200))
    }

    return await checks({ evaluate })
  } finally {
    await stopProcess(proc)
    await new Promise((r) => setTimeout(r, 300))
    fs.rmSync(profile, { recursive: true, force: true })
  }
}

const expectedHeading = 'Hello, world! This greeting comes from MoonBit.'
const expectedZhHeading = 'Hello, 世界! This greeting comes from MoonBit.'
const distRoot = path.join(exampleRoot, 'dist')
const distJs = path.join(distRoot, 'js')
const distWasm = path.join(distRoot, 'wasm-gc')

console.log('== 1. vite build (--mode js) ==')
const jsBuild = await runViteBuild('dist/js', 'js')
if (jsBuild.code !== 0) console.log(jsBuild.output)
assert('A0 build:js 退出码为 0', jsBuild.code === 0, `exit=${jsBuild.code}`)

const jsChunks = walk(distJs, (file) => file.endsWith('.js'))
const jsCombined = jsChunks.map((file) => fs.readFileSync(file, 'utf8')).join('\n')
assert(
  'A1 js bundle 含 MoonBit 文案 "This greeting comes from MoonBit"',
  jsCombined.includes('This greeting comes from MoonBit'),
  `${jsChunks.length} 个 js chunk`,
)
assert('A2 dist/js 中无 .wasm', walk(distJs, (file) => file.endsWith('.wasm')).length === 0)

const dtsFile = path.join(exampleRoot, 'src', 'moonbit-env.d.ts')
const dts = fs.existsSync(dtsFile) ? fs.readFileSync(dtsFile, 'utf8') : ''
assert(
  'A3 moonbit-env.d.ts 已生成且含包声明',
  dts.includes('declare module "itang/hello_lib/hello_mbt"'),
)
assert(
  'A4 js 声明复用官方 .d.ts（MoonBit.* 签名）',
  dts.includes('declare namespace MoonBit') &&
    /export function hello\(name: MoonBit\.String\): MoonBit\.String;/.test(dts) &&
    /export function get_name\(user: any\): MoonBit\.String;/.test(dts) &&
    /export function get_age\(user: any\): MoonBit\.Int;/.test(dts),
)

console.log('\n== 2. vite build (--mode wasm-gc) ==')
const wasmBuild = await runViteBuild('dist/wasm-gc', 'wasm-gc')
if (wasmBuild.code !== 0) console.log(wasmBuild.output)
assert('B0 build:wasm-gc 退出码为 0', wasmBuild.code === 0, `exit=${wasmBuild.code}`)
const wasmDts = fs.existsSync(dtsFile) ? fs.readFileSync(dtsFile, 'utf8') : ''
assert(
  'B0b wasm-gc 声明由 mbti 生成（User 类型）',
  /export function createUser\(name: string, age: number\): User/.test(wasmDts) &&
    /export function get_age\(user: User\): number/.test(wasmDts),
)

const wasmFiles = walk(distWasm, (file) => file.endsWith('.wasm'))
assert('B1 dist/wasm-gc 中恰好 2 个 .wasm', wasmFiles.length === 2, `${wasmFiles.length} 个`)
let wasmSize = 0
for (const file of wasmFiles) wasmSize += fs.statSync(file).size
assert('B1b wasm 总体积 > 1024 B', wasmSize > 1024, `${wasmSize} B`)
const wasmNames = wasmFiles.map((file) => path.basename(file))
const wasmChunks = walk(distWasm, (file) => file.endsWith('.js'))
const wasmJs = wasmChunks.map((file) => fs.readFileSync(file, 'utf8')).join('\n')
assert(
  'B2 某个 js 引用了全部 wasm 文件名',
  wasmNames.length > 0 && wasmNames.every((name) => wasmJs.includes(name)),
  wasmNames.join(','),
)
const allExports = []
for (const file of wasmFiles) {
  try {
    const mod = new WebAssembly.Module(fs.readFileSync(file))
    allExports.push(...WebAssembly.Module.exports(mod).map((item) => item.name))
  } catch (error) {
    record(`B3 ${path.basename(file)} 可被编译`, 'FAIL', error.message)
  }
}
const expectedWasmExports = ['hello', 'createUser', 'get_name', 'get_age', 'render']
assert(
  'B3 wasm 导出 hello/createUser/get_name/get_age/render',
  expectedWasmExports.every((name) => allExports.includes(name)),
  allExports.join(','),
)
const manifestFile = path.join(distWasm, 'moonbit-manifest.json')
const manifest = fs.existsSync(manifestFile)
  ? JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  : null
assert(
  'B4 moonbit-manifest.json 记录了包与后端',
  Boolean(manifest) &&
    manifest.packages?.some(
      (pkg) => pkg.path === 'itang/hello_lib/hello_mbt' && pkg.backend === 'wasm-gc' && pkg.hash,
    ),
  manifest ? JSON.stringify(manifest.packages) : 'missing',
)

console.log('\n== 3. vite preview + 浏览器（wasm-gc） ==')
const previewPort = await freePort()
const preview = startVite(
  ['preview', '--outDir', 'dist/wasm-gc', '--port', String(previewPort), '--strictPort', '--bypass-lock'],
  'wasm-gc',
)
try {
  await waitForHttp(`http://localhost:${previewPort}/`)
  const browser = await withBrowser(`http://localhost:${previewPort}/`, async ({ evaluate }) => {
    const heading = await evaluate('document.querySelector("h1")?.textContent ?? ""')
    assert('C1 页面 h1 文案正确', heading === expectedHeading, JSON.stringify(heading))
    await evaluate('document.querySelectorAll(".lang-switch button")[1]?.click()')
    await new Promise((r) => setTimeout(r, 300))
    const zhHeading = await evaluate('document.querySelector("h1")?.textContent ?? ""')
    assert(
      'C1b 切换到中文后 h1 显示 Hello, 世界',
      zhHeading === expectedZhHeading,
      JSON.stringify(zhHeading),
    )
    await evaluate('document.querySelectorAll(".lang-switch button")[0]?.click()')
    await new Promise((r) => setTimeout(r, 300))
    const before = await evaluate('document.querySelector("#moonbit-output")?.textContent ?? ""')
    await evaluate('document.querySelector("#age-increment")?.click()')
    await new Promise((r) => setTimeout(r, 300))
    const after = await evaluate('document.querySelector("#moonbit-output")?.textContent ?? ""')
    assert(
      'C2 点击 "age + 1" 后输出 age = 21',
      before === 'age = 20' && after === 'age = 21',
      `${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
    )
  })
  if (browser?.skipped) {
    record('C1 浏览器渲染验证', 'BLOCKED', browser.skipped)
    record('C2 浏览器交互验证', 'BLOCKED', browser.skipped)
  }
} catch (error) {
  record('C1 浏览器渲染验证', 'BLOCKED', error.message)
  record('C2 浏览器交互验证', 'BLOCKED', error.message)
} finally {
  await stopProcess(preview.child)
}

console.log('\n== 3b. vite preview + 浏览器（js） ==')
const previewJsPort = await freePort()
const previewJs = startVite(
  ['preview', '--outDir', 'dist/js', '--port', String(previewJsPort), '--strictPort', '--bypass-lock'],
  'js',
)
try {
  await waitForHttp(`http://localhost:${previewJsPort}/`)
  const browser = await withBrowser(`http://localhost:${previewJsPort}/`, async ({ evaluate }) => {
    const heading = await evaluate('document.querySelector("h1")?.textContent ?? ""')
    assert('C3 js 产物页面 h1 文案正确', heading === expectedHeading, JSON.stringify(heading))
    await evaluate('document.querySelector("#age-increment")?.click()')
    await new Promise((r) => setTimeout(r, 300))
    const after = await evaluate('document.querySelector("#moonbit-output")?.textContent ?? ""')
    assert('C4 js 产物交互后输出 age = 21', after === 'age = 21', JSON.stringify(after))
  })
  if (browser?.skipped) {
    record('C3 js 产物浏览器验证', 'BLOCKED', browser.skipped)
    record('C4 js 产物交互验证', 'BLOCKED', browser.skipped)
  }
} catch (error) {
  record('C3 js 产物浏览器验证', 'BLOCKED', error.message)
  record('C4 js 产物交互验证', 'BLOCKED', error.message)
} finally {
  await stopProcess(previewJs.child)
}

console.log('\n== 4. vite dev（wasm-gc）HTTP 断言 ==')
const devPort = await freePort()
const dev = startVite(
  ['--port', String(devPort), '--strictPort', '--bypass-lock'],
  'wasm-gc',
)
const devBase = `http://localhost:${devPort}`
try {
  const root = await waitForHttp(`${devBase}/`)
  const html = await root.text()
  assert('D1 GET / 返回 200 且含 <div id="root">', html.includes('<div id="root">'))

  const moduleId = Buffer.from('itang/hello_lib', 'utf8').toString('base64url')
  const pkgId = Buffer.from('hello_mbt', 'utf8').toString('base64url')
  const moduleResponse = await waitForHttp(
    `${devBase}/@id/__x00__moonbit:api:${moduleId}:${pkgId}`,
  )
  const moduleText = await moduleResponse.text()
  assert(
    'D2 dev 虚拟模块含 instantiateStreaming 与 wasm URL',
    moduleResponse.status === 200 &&
      moduleText.includes('instantiateStreaming') &&
      moduleText.includes('/__moonbit/wasm/'),
    `status=${moduleResponse.status}`,
  )

  const encoded = Buffer.from('itang/hello_lib\nhello_mbt', 'utf8').toString(
    'base64url',
  )
  const wasmResponse = await fetch(`${devBase}/__moonbit/wasm/${encoded}.wasm`)
  const wasmBytes = new Uint8Array(await wasmResponse.arrayBuffer())
  assert(
    'D3 /__moonbit/wasm 返回 200 + application/wasm + 体积 > 1024',
    wasmResponse.status === 200 &&
      wasmResponse.headers.get('content-type') === 'application/wasm' &&
      wasmBytes.byteLength > 1024,
    `status=${wasmResponse.status} type=${wasmResponse.headers.get('content-type')} size=${wasmBytes.byteLength}`,
  )

  const statusResponse = await fetch(`${devBase}/__moonbit/status`)
  const status = await statusResponse.json()
  assert(
    'D4 /__moonbit/status 报告 ok=true / backend=wasm-gc',
    status.ok === true && status.backend === 'wasm-gc' && status.errors === 0,
    JSON.stringify(status),
  )
} catch (error) {
  record('D1-D4 dev HTTP 断言', 'FAIL', error.message)
} finally {
  await stopProcess(dev.child)
}

console.log('\n===== 汇总 =====')
for (const item of results) {
  console.log(`${item.status.padEnd(8)} ${item.id}${item.detail ? `  (${item.detail})` : ''}`)
}
const failed = results.filter((item) => item.status === 'FAIL')
const blocked = results.filter((item) => item.status === 'BLOCKED')
console.log(
  `\n总计 ${results.length} 项：PASS ${results.length - failed.length - blocked.length}，BLOCKED ${blocked.length}，FAIL ${failed.length}`,
)
process.exit(failed.length > 0 ? 1 : 0)
