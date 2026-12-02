import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { copyExample } from './fixture.js'

/**
 * Install the example's MoonBit dependencies once per test run, then expose the
 * resulting `.mooncakes` directory so fixtures can copy it instead of hitting
 * the registry again. The build outputs themselves are still produced from
 * scratch in every fixture.
 */
export default function setup(): () => void {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'vite-moonbit-seed-'))
  try {
    copyExample(dir)
    execFileSync('moon', ['build', '--target', 'js', '--output-json', 'src/hello_mbt'], {
      cwd: dir,
      stdio: 'pipe',
      timeout: 300_000,
      windowsHide: true,
    })
    const seed = path.join(dir, '.mooncakes')
    if (fs.existsSync(seed)) {
      process.env.VITE_MOONBIT_MOONCAKES_SEED = seed
      console.log('[integration] mooncakes seed ready; fixtures will reuse it')
    }
  } catch (error) {
    console.warn(
      `[integration] mooncakes 预热失败，各 fixture 将自行安装依赖：${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }

  return () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
    } catch (error) {
      console.warn(`[integration] failed to remove seed ${dir}: ${String(error)}`)
    }
  }
}
