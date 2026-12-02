import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { PackageMeta } from '../../src/workspace.js'
import {
  analyzePackage,
  emitDts,
  isJsIdentifier,
  packageSpecifier,
  tsType,
  writeDts,
} from '../../src/dts.js'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-moonbit-dts-'))
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }))

const mbtiFile = path.join(tempDir, 'pkg.generated.mbti')
fs.writeFileSync(mbtiFile, 'pub fn hello(name : String) -> String\n')
fs.writeFileSync(
  path.join(tempDir, 'hello.mbt'),
  [
    '#export_name("hello")',
    'pub fn hello(name : String) -> String {',
    '  name',
    '}',
    '',
    '#export_name("createUser")',
    'pub fn createUser(name : String, age : Int32) -> User {',
    '  User::{ name, age }',
    '}',
    '',
    'pub struct User {',
    '  name : String',
    '  age : Int32',
    '}',
    '',
  ].join('\n'),
)
fs.writeFileSync(path.join(tempDir, 'hello_test.mbt'), '#export_name("nope")\npub fn nope() -> Unit {\n}\n')

const meta: PackageMeta = {
  path: 'hello_mbt',
  dir: tempDir,
  moonPkgFile: path.join(tempDir, 'moon.pkg'),
  mbtiFile,
  kind: 'foreign_library',
  useJsBuiltinString: true,
  artifactName: 'hello_mbt',
  packageId: 'itang/hello_lib/hello_mbt',
  mtimeMs: 0,
}

describe('analyzePackage', () => {
  it('从 mbti + 源码提取 #export_name 导出与不透明类型', () => {
    const api = analyzePackage(meta)
    expect(api.exports.map((fn) => fn.exportName)).toEqual(['hello', 'createUser'])
    expect(api.exports[0]).toEqual({
      exportName: 'hello',
      moonName: 'hello',
      params: [{ name: 'name', type: 'String' }],
      ret: 'String',
    })
    expect(api.exports[1]?.params.map((param) => param.type)).toEqual(['String', 'Int32'])
    expect(api.opaqueTypes).toEqual(['User'])
  })
})

describe('tsType', () => {
  const opaque = new Set(['User'])
  const cases: [string, string][] = [
    ['Int', 'number'],
    ['UInt64', 'bigint'],
    ['Double', 'number'],
    ['Bool', 'boolean'],
    ['String', 'string'],
    ['Unit', 'void'],
    ['Bytes', 'Uint8Array'],
    ['Array[String]', 'string[]'],
    ['Array[Option[Int]]', '(number | undefined)[]'],
    ['Option[Int]', 'number | undefined'],
    ['Result[Int, String]', '{ ok: number } | { err: string }'],
    ['Map[String, Int]', 'Map<string, number>'],
    ['User', 'User'],
    ['Unknown', 'unknown'],
    ['?Int', 'number'],
  ]
  for (const [input, expected] of cases) {
    it(`${input} → ${expected}`, () => {
      expect(tsType(input, opaque)).toBe(expected)
    })
  }
})

describe('emitDts / writeDts', () => {
  const api = analyzePackage(meta)

  it('为 wasm-gc 后端生成环境声明、?url、?raw 与 env 模块', () => {
    const text = emitDts([{ kind: 'wasm-gc', moduleName: 'itang/hello_lib', pkgPath: 'hello_mbt', api }])
    expect(text).toContain('declare module "itang/hello_lib/hello_mbt"')
    expect(text).toContain('export interface User')
    expect(text).toContain('export function hello(name: string): string')
    expect(text).toContain('export function createUser(name: string, age: number): User')
    expect(text).toContain('declare module "itang/hello_lib/hello_mbt?url"')
    expect(text).toContain('declare module "itang/hello_lib/hello_mbt?raw"')
    expect(text).toContain('declare module "virtual:moonbit/env"')
  })

  it('js 后端内联官方 .d.ts 并去掉 import type', () => {
    const text = emitDts([
      {
        kind: 'js',
        moduleName: 'itang/hello_lib',
        pkgPath: 'hello_mbt',
        declarations: "import type { Base } from './base'\nexport function hello(name: string): string",
      },
    ])
    expect(text).toContain('declare module "itang/hello_lib/hello_mbt"')
    expect(text).toContain('export function hello(name: string): string')
    expect(text).not.toContain("import type { Base } from './base'")
  })

  it('包装 moonbit.d.ts 为全局命名空间', () => {
    const text = emitDts(
      [{ kind: 'wasm-gc', moduleName: 'm', pkgPath: 'p', api: { exports: [], opaqueTypes: [] } }],
      'import type { X } from "x"\ninterface MoonBitInt { readonly x: number }',
    )
    expect(text).toContain('declare namespace MoonBit {')
    expect(text).toContain('interface MoonBitInt')
    expect(text).not.toContain('import type { X }')
  })

  it('writeDts 写入一次，内容不变时返回 false', () => {
    const file = path.join(tempDir, 'out', 'moonbit-env.d.ts')
    const content = emitDts([])
    expect(writeDts(file, content)).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(writeDts(file, content)).toBe(false)
  })
})

describe('工具函数', () => {
  it('isJsIdentifier', () => {
    expect(isJsIdentifier('hello')).toBe(true)
    expect(isJsIdentifier('$x_1')).toBe(true)
    expect(isJsIdentifier('1x')).toBe(false)
    expect(isJsIdentifier('a-b')).toBe(false)
  })

  it('packageSpecifier', () => {
    expect(packageSpecifier('m', 'p')).toBe('m/p')
    expect(packageSpecifier('m', '')).toBe('m')
  })
})
