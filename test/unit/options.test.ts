import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { normalizeOptions } from '../../src/options.js'

describe('normalizeOptions', () => {
  it('填充默认值', () => {
    const options = normalizeOptions()
    expect(options.backend).toBe('js')
    expect(options.profile).toEqual({ dev: 'debug', build: 'release' })
    expect(options.moonBin).toBe('moon')
    expect(options.extraArgs).toEqual([])
    expect(options.types).toEqual({ outFile: undefined })
    expect(options.watch).toEqual({ debounce: 80 })
    expect(options.ssr).toBe('auto')
    expect(options.wasm).toEqual({
      loadMode: 'tla',
      builtins: true,
      importedStringConstants: '_',
    })
    expect(options.timeout).toBe(120_000)
    expect(options.logLevel).toBe('info')
    expect(options.roots).toEqual(['.'])
  })

  it('接受 roots，拒绝空数组或空路径', () => {
    expect(normalizeOptions({ roots: ['..', 'packages/a'] }).roots).toEqual([
      '..',
      'packages/a',
    ])
    expect(() => normalizeOptions({ roots: [] })).toThrow(/options\.roots/)
    expect(() => normalizeOptions({ roots: ['  '] })).toThrow(/options\.roots/)
  })

  it('接受字符串 profile 与对象 profile', () => {
    expect(normalizeOptions({ profile: 'release' }).profile).toEqual({
      dev: 'release',
      build: 'release',
    })
    expect(normalizeOptions({ profile: { dev: 'debug' } }).profile).toEqual({
      dev: 'debug',
      build: 'release',
    })
    expect(normalizeOptions({ profile: { build: 'debug' } }).profile).toEqual({
      dev: 'debug',
      build: 'debug',
    })
  })

  it('拒绝非法或未实现的 backend', () => {
    expect(() => normalizeOptions({ backend: 'native' as never })).toThrow(/Invalid backend/)
    expect(() => normalizeOptions({ backend: 'wasm' })).toThrow(/planned for P2/)
  })

  it('auto 后端合法', () => {
    expect(normalizeOptions({ backend: 'auto' }).backend).toBe('auto')
  })

  it('拒绝 ssr: wasm-gc', () => {
    expect(() => normalizeOptions({ ssr: 'wasm-gc' })).toThrow(/use the js backend for SSR/)
  })

  it('types 与 watch 可关闭', () => {
    expect(normalizeOptions({ types: false }).types).toBe(false)
    expect(normalizeOptions({ watch: false }).watch).toBe(false)
  })

  it('types.outFile 与 watch.debounce 透传', () => {
    expect(normalizeOptions({ types: { outFile: 'src/env.d.ts' } }).types).toEqual({
      outFile: 'src/env.d.ts',
    })
    expect(normalizeOptions({ watch: { debounce: 5 } }).watch).toEqual({ debounce: 5 })
  })

  it('debounce 为负时报错，为 0 时回落默认值', () => {
    expect(() => normalizeOptions({ watch: { debounce: -1 } })).toThrow(/must not be negative/)
    expect(normalizeOptions({ watch: { debounce: 0 } }).watch).toEqual({ debounce: 80 })
  })

  it('targetDir 解析为绝对路径', () => {
    expect(normalizeOptions({ targetDir: 'tmp/build' }).targetDir).toBe(
      path.resolve('tmp/build'),
    )
  })
})
