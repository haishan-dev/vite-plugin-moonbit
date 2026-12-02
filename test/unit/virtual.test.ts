import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { normalizeOptions } from '../../src/options.js'
import type { PackageMeta } from '../../src/workspace.js'
import type { ArtifactRecord } from '../../src/scheduler.js'
import type { PackageApi } from '../../src/dts.js'
import {
  artifactPublicId,
  decodePart,
  encodePart,
  internalApiId,
  internalEnvId,
  internalRawId,
  internalUrlId,
  parseArtifactPublicId,
  parseInternalId,
  renderApiModule,
  renderEnvModule,
  renderRawModule,
  renderUrlModule,
  type RenderContext,
} from '../../src/virtual.js'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-moonbit-virtual-'))
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }))

const artifactFile = path.join(tempDir, 'hello_mbt.js')
fs.writeFileSync(artifactFile, 'export const hello = () => "hi"\n')
const wasmFile = path.join(tempDir, 'hello_mbt.wasm')
fs.writeFileSync(wasmFile, Buffer.from([0, 97, 115, 109]))

const meta: PackageMeta = {
  path: 'hello_mbt',
  dir: tempDir,
  moonPkgFile: path.join(tempDir, 'moon.pkg'),
  mbtiFile: path.join(tempDir, 'pkg.generated.mbti'),
  kind: 'foreign_library',
  useJsBuiltinString: true,
  artifactName: 'hello_mbt',
  packageId: 'itang/hello_lib/hello_mbt',
  mtimeMs: 0,
}

const api: PackageApi = {
  exports: [
    {
      exportName: 'hello',
      moonName: 'hello',
      params: [{ name: 'name', type: 'String' }],
      ret: 'String',
    },
  ],
  opaqueTypes: [],
}

function makeContext(overrides: Partial<RenderContext> = {}): RenderContext {
  const artifact: ArtifactRecord = {
    pkgPath: 'hello_mbt',
    backend: 'js',
    profile: 'debug',
    path: artifactFile,
    hash: 'h1',
  }
  return {
    command: 'serve',
    envName: 'client',
    base: '/',
    options: normalizeOptions(),
    moduleName: 'itang/hello_lib',
    meta,
    artifact,
    api,
    hash: 'h1',
    emitCache: new Map(),
    emitFile: () => {
      throw new Error('emitFile must not be called in serve mode')
    },
    ...overrides,
  }
}

describe('id 编解码', () => {
  it('base64url 往返任意字符串', () => {
    for (const value of ['itang/hello_lib', '', '中文/包', 'a:b/c d']) {
      expect(decodePart(encodePart(value))).toBe(value)
    }
  })

  it('内部 id 往返', () => {
    expect(parseInternalId(internalApiId('m/n', 'pkg'))).toEqual({
      kind: 'api',
      moduleName: 'm/n',
      pkgPath: 'pkg',
    })
    expect(parseInternalId(internalUrlId('m', ''))).toEqual({
      kind: 'url',
      moduleName: 'm',
      pkgPath: '',
    })
    expect(parseInternalId(internalRawId('m', 'p'))).toEqual({
      kind: 'raw',
      moduleName: 'm',
      pkgPath: 'p',
    })
    expect(parseInternalId(internalEnvId())).toEqual({ kind: 'env' })
  })

  it('非法内部 id 返回 null', () => {
    expect(parseInternalId('not-virtual')).toBeNull()
    expect(parseInternalId('\0moonbit:api:onlyone')).toBeNull()
    expect(parseInternalId('\0moonbit:unknown:YQ:Yg')).toBeNull()
  })

  it('公开 artifact id 往返（含模块根包）', () => {
    expect(parseArtifactPublicId(artifactPublicId('itang/hello_lib', 'hello_mbt'))).toEqual({
      moduleName: 'itang/hello_lib',
      pkgPath: 'hello_mbt',
    })
    expect(parseArtifactPublicId(artifactPublicId('m', ''))).toEqual({
      moduleName: 'm',
      pkgPath: '',
    })
    expect(parseArtifactPublicId('virtual:other')).toBeNull()
  })
})

describe('虚拟模块渲染', () => {
  it('js 后端直接 re-export 产物', () => {
    const code = renderApiModule(makeContext())
    expect(code).toContain('export * from "virtual:moonbit-artifact/')
  })

  it('wasm-gc tla 模式生成自执行 loader 与导出', () => {
    const artifact: ArtifactRecord = {
      pkgPath: 'hello_mbt',
      backend: 'wasm-gc',
      profile: 'debug',
      path: wasmFile,
      hash: 'h1',
    }
    const code = renderApiModule(makeContext({ artifact }))
    expect(code).toContain('WebAssembly.instantiateStreaming')
    expect(code).toContain('await __instantiate()')
    expect(code).toContain('export const hello = __exports["hello"]')
    expect(code).toContain('/__moonbit/wasm/')
  })

  it('wasm-gc manual 模式导出 init()', () => {
    const artifact: ArtifactRecord = {
      pkgPath: 'hello_mbt',
      backend: 'wasm-gc',
      profile: 'debug',
      path: wasmFile,
      hash: 'h1',
    }
    const code = renderApiModule(
      makeContext({ artifact, options: normalizeOptions({ wasm: { loadMode: 'manual' } }) }),
    )
    expect(code).toContain('export async function init()')
    expect(code).toContain('call await init() before using')
  })

  it('build 模式下 wasm 走 emitFile', () => {
    const artifact: ArtifactRecord = {
      pkgPath: 'hello_mbt',
      backend: 'wasm-gc',
      profile: 'debug',
      path: wasmFile,
      hash: 'h1',
    }
    const emitFile = vi.fn(() => 'ref-1')
    const code = renderApiModule(
      makeContext({ artifact, command: 'build', emitFile }),
    )
    expect(emitFile).toHaveBeenCalledTimes(1)
    expect(code).toContain('import.meta.ROLLUP_FILE_URL_ref-1')
  })

  it('wasm 线性内存后端明确报错', () => {
    const artifact: ArtifactRecord = {
      pkgPath: 'hello_mbt',
      backend: 'wasm',
      profile: 'debug',
      path: wasmFile,
      hash: 'h1',
    }
    expect(() => renderApiModule(makeContext({ artifact }))).toThrow(/planned for P2/)
  })

  it('?url 仅支持 wasm-gc', () => {
    const artifact: ArtifactRecord = {
      pkgPath: 'hello_mbt',
      backend: 'wasm-gc',
      profile: 'debug',
      path: wasmFile,
      hash: 'h1',
    }
    const code = renderUrlModule(makeContext({ artifact }))
    expect(code).toContain('/__moonbit/wasm/')
    expect(code).toContain('export default url')
    expect(() => renderUrlModule(makeContext())).toThrow(/only available for the wasm-gc backend/)
  })

  it('?raw 按后端返回文本或 base64', () => {
    expect(renderRawModule(makeContext())).toContain('"export const hello')
    const artifact: ArtifactRecord = {
      pkgPath: 'hello_mbt',
      backend: 'wasm-gc',
      profile: 'debug',
      path: wasmFile,
      hash: 'h1',
    }
    expect(renderRawModule(makeContext({ artifact }))).toContain(
      Buffer.from([0, 97, 115, 109]).toString('base64'),
    )
  })

  it('env 模块输出合法 JSON', () => {
    const code = renderEnvModule({
      backend: 'js',
      profile: 'debug',
      packages: ['itang/hello_lib/hello_mbt'],
      hashes: { 'itang/hello_lib/hello_mbt': 'h1' },
    })
    expect(code.startsWith('export default ')).toBe(true)
    const value = JSON.parse(code.slice('export default '.length))
    expect(value.backend).toBe('js')
  })
})
