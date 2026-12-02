import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { MoonWorkspace, findMoonRoot } from '../../src/workspace.js'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-moonbit-ws-'))
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-moonbit-empty-'))
afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
  fs.rmSync(emptyDir, { recursive: true, force: true })
})

function write(rel: string, content: string): void {
  const file = path.join(tempDir, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

write('moon.mod', 'name = "itang/hello_lib"\nversion = "0.1.0"\nsource = "src"\n')
write(
  'src/hello_mbt/moon.pkg',
  'pkgtype(kind: "foreign_library")\noptions(link: { "wasm-gc": { "use-js-builtin-string": true } })\n',
)
write('src/hello_mbt/hello.mbt', 'pub fn hello() -> String { "hi" }\n')
write('src/lib/moon.pkg', '\n')
write('src/plain/moon.pkg', 'pkgtype(kind: "foreign_library")\n')
write('src/_build/ignored/moon.pkg', '\n')
write('src/.mooncakes/dep/moon.pkg', '\n')
write('src/node_modules/dep/moon.pkg', '\n')

describe('MoonWorkspace', () => {
  const workspace = new MoonWorkspace({ root: tempDir })

  it('解析 moon.mod 的名称与 source', () => {
    expect(workspace.moonRoot).toBe(tempDir)
    expect(workspace.moduleName).toBe('itang/hello_lib')
    expect(workspace.sourceRoot).toBe(path.join(tempDir, 'src'))
  })

  it('packageDir / buildPath / packageId', () => {
    expect(workspace.packageDir('hello_mbt')).toBe(path.join(tempDir, 'src', 'hello_mbt'))
    expect(workspace.buildPath('hello_mbt')).toBe('src/hello_mbt')
    expect(workspace.packageId('hello_mbt')).toBe('itang/hello_lib/hello_mbt')
    expect(workspace.packageId('')).toBe('itang/hello_lib')
  })

  it('解析 moon.pkg 元数据', () => {
    const meta = workspace.packageMeta('hello_mbt')
    expect(meta.kind).toBe('foreign_library')
    expect(meta.useJsBuiltinString).toBe(true)
    expect(meta.artifactName).toBe('hello_mbt')
    expect(meta.packageId).toBe('itang/hello_lib/hello_mbt')
    expect(meta.path).toBe('hello_mbt')
  })

  it('listPackages 跳过 _build/.mooncakes/node_modules', () => {
    expect(workspace.listPackages().map((meta) => meta.path)).toEqual([
      'hello_mbt',
      'lib',
      'plain',
    ])
  })

  it('validatePackage 区分 library / foreign_library / js-string', () => {
    expect(() => workspace.validatePackage('lib', 'js')).toThrow(/is a library/)
    expect(workspace.validatePackage('hello_mbt', 'js')).toEqual([])
    expect(workspace.validatePackage('hello_mbt', 'wasm-gc')).toEqual([])
    expect(workspace.validatePackage('plain', 'wasm-gc')[0]).toMatch(/use-js-builtin-string/)
  })

  it('isMoonSource / isWatchedFile', () => {
    const mbt = path.join(tempDir, 'src', 'hello_mbt', 'hello.mbt')
    expect(workspace.isMoonSource(mbt)).toBe(true)
    expect(workspace.isMoonSource(path.join(tempDir, 'src', 'App.tsx'))).toBe(false)
    expect(workspace.isMoonSource(path.join(tempDir, 'src', '_build', 'x.mbt'))).toBe(false)
    expect(workspace.isWatchedFile(mbt)).toBe(true)
    expect(workspace.isWatchedFile(path.join(tempDir, 'moon.mod'))).toBe(true)
    expect(workspace.isWatchedFile(path.join(tempDir, 'src', 'moon.pkg'))).toBe(true)
    expect(workspace.isWatchedFile(path.join(tempDir, 'src', 'hello_mbt', 'notes.txt'))).toBe(false)
  })
})

describe('findMoonRoot', () => {
  it('从子目录向上查找 moon.mod', () => {
    expect(findMoonRoot(path.join(tempDir, 'src', 'hello_mbt'))).toBe(tempDir)
  })

  it('找不到时给出可操作的错误', () => {
    expect(() => findMoonRoot(emptyDir)).toThrow(/Could not find moon.mod/)
  })
})
