# @haishan-dev/vite-plugin-moonbit

[![CI](https://github.com/haishan-dev/vite-plugin-moonbit/actions/workflows/ci.yml/badge.svg)](https://github.com/haishan-dev/vite-plugin-moonbit/actions/workflows/ci.yml)

让 MoonBit 融入常规 Vite 工作流：在 TS/JS 里用普通模块名 import MoonBit 包，由 `vite dev` / `vite build` 按需编译。

支持的后端：`js`（默认）与 `wasm-gc`；线性内存 `wasm` 为 P2 规划项，本版本未实现。

设计文档：[docs/vite-plugin-moonbit-design.md](docs/vite-plugin-moonbit-design.md)

踩坑记录：[docs/windows-mooncakes-rename-race.md](docs/windows-mooncakes-rename-race.md)

English: [README.md](README.md)

## 前置要求

- Node.js >= 20.19
- MoonBit 工具链 `moon` >= 0.1.20261126（需要 `moon build --output-json`）
- 浏览器端 `wasm-gc` 需要 JS String Builtins（Chrome 131+）；Node/SSR 请使用 `js` 后端

## 安装

```bash
npm i -D @haishan-dev/vite-plugin-moonbit
```

`vite` >= 6 为 peer 依赖。

## 快速开始

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import moonbit from '@haishan-dev/vite-plugin-moonbit'

export default defineConfig({
  // 默认 js 后端；需要 wasm 时传 { backend: 'wasm-gc' }
  plugins: [moonbit()],
})
```

在 `package.json` 中登记本地 MoonBit 模块（不是 npm 依赖）：

```json
{
  "moonbit": {
    "dependencies": {
      "itang/hello_lib": "local:."
    }
  }
}
```

随后按 `<module>/<package>` 直接 import：

```ts
import { hello } from 'itang/hello_lib/hello_mbt'
```

包声明在模块根目录（`moon.pkg` 与 `moon.mod` 同层）时，直接用模块名 import：

```ts
import { greet } from 'username/hello-mbt'
```

说明：

- 目标包必须是 `foreign_library`，并通过 `#export_name` 导出函数，才能被 import。这是 MoonBit 工具链的限制，不是插件配置：`js` 产物只导出带 `#export_name` 的函数，普通 `library` 包不会生成独立的 `.js` 产物。
- mooncakes 依赖（如 `riantr/moonbit_markdown`）在 `moon.mod` 中声明；要给 TS/JS 使用，需再写一个本地 `foreign_library` 包装包，例如示例里的 `src/markdown_lib`。

## 工作原理

- import 到已声明的 MoonBit 包时，插件执行 `moon build --target <backend>`，并通过 `--output-json` 记录产物路径。
- `js`：虚拟模块直接 re-export 编译后的 `.js`，交给 Vite 正常打包。
- `wasm-gc`：虚拟模块包含加载器；dev 下 `.wasm` 由 `/__moonbit/wasm/...` 提供，build 时输出为哈希命名的资源。
- 类型声明写入 `moonbit-env.d.ts`（可配置）。`js` 后端复用 MoonBit 官方 `.d.ts`；`wasm-gc` 由包的 `.mbti` 生成。

## 配置

```ts
moonbit({
  backend: 'js',
  profile: { dev: 'debug', build: 'release' },
  types: { outFile: 'src/moonbit-env.d.ts' },
})
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `projectRoot` | 从 Vite root 向上查找最近的 `moon.mod` | MoonBit 模块根 |
| `backend` | `'js'` | `'js'` / `'wasm-gc'` / `'auto'`（客户端 wasm-gc、SSR 用 js） |
| `profile` | `{ dev: 'debug', build: 'release' }` | `moon build` 的 profile；`build` 会追加 `--release` |
| `types` | `true` | `false` 关闭类型声明；`{ outFile }` 指定输出路径 |
| `watch` | `{ debounce: 80 }` | dev 重建防抖；`false` 关闭监听 |
| `ssr` | `'auto'` | SSR 策略：`'js'` / `'error'`；SSR 不允许 wasm-gc |
| `wasm.loadMode` | `'tla'` | `'tla'` 直接导出模块；`'manual'` 导出 `init()` |
| `wasm.builtins` | `true` | 启用 JS String Builtins |
| `wasm.importedStringConstants` | `'_'` | 必须与 `moon.pkg` 中的模块名一致 |
| `moonBin` | `'moon'` | `moon` 可执行文件路径 |
| `extraArgs` | `[]` | 追加给 `moon build` 的参数，如 `['--deny-warn']` |
| `targetDir` | 无 | 传给 `--target-dir`；默认复用仓库 `_build` 增量缓存 |
| `timeout` | `120000` | 构建超时（毫秒） |
| `logLevel` | `'info'` | `'silent'` / `'info'` / `'debug'` |

## 后端

一次构建只产出一种后端。

| 后端 | 产物 | 适用场景 |
| --- | --- | --- |
| `js`（默认） | 纯 JS，无 `.wasm` | 所有环境，含 Node/SSR |
| `wasm-gc` | `.wasm` + 加载器 | 支持 JS String Builtins 的浏览器 |

后端通过插件选项选择。示例工程把 `vite --mode js|wasm-gc` 映射为插件选项；这套映射写在示例的 `vite.config.ts` 里，不属于插件本身。

## 热更新

- 修改 `.mbt`、`moon.pkg` 或 `moon.mod` 会触发增量重建。
- 只失效产物变化的包，并把对应虚拟模块返回给 Vite 做 HMR；没有 HMR 边界时由 Vite 自动回退整页刷新。
- Vite root 之外的 MoonBit 模块采用重建 + 整页刷新。

## 类型声明

- 在 Vite 启动时生成，构建后刷新；默认文件为 `<vite root>/moonbit-env.d.ts`。
- 该文件必须被纳入 TypeScript 编译范围，否则 import 会报 `TS2307 Cannot find module '<module>/<package>'`。将其加入 `tsconfig` 的 `include` / `files`，或用 `types.outFile` 指向已被包含的目录。
- `compilerOptions.types` 管不到它：该选项只限制自动加载的 `@types/*` 包，通过 `include` 纳入的 `.d.ts` 始终参与编译。
- 建议开启 `skipLibCheck: true`，避免生成声明（尤其 `wasm-gc` 由 `.mbti` 生成的部分）触发库检查报错。
- `js` 的声明来自 MoonBit 官方 `.d.ts`；`wasm-gc` 的声明来自 `.mbti`，只覆盖跨边界的基础类型。
- 它属于生成物：要么入库并保持与源码同步，要么不入库、在类型检查前生成。CI 中先跑 `vite build`，单独执行 `tsc --noEmit` 不会生成它。

最小 `tsconfig.json` 示例：

```json
{
  "compilerOptions": {
    "skipLibCheck": true
  },
  "include": ["src", "vite.config.ts"]
}
```

## 仓库示例

示例仅存在于仓库中，不随 npm 包发布：[examples/vite-react-moonbit](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-react-moonbit)。

```
examples/vite-react-moonbit/
├─ moon.mod              # 模块根，source = "src"
├─ src/moon.pkg          # 模块根包，按 "itang/hello_lib" 引入
├─ src/root.mbt
├─ src/hello_mbt/        # MoonBit 包（foreign_library）
├─ src/markdown_lib/     # mooncakes 包的本地包装
```

本仓库的开发命令：

```bash
npm install
npm run build          # 编译插件到 dist/
npm run dev            # 启动示例（js 后端）
npm run build:js       # 示例构建 js
npm run build:wasm-gc  # 示例构建 wasm-gc
npm run typecheck      # 插件类型检查
npm run typecheck:example
npm run typecheck:test # 测试代码类型检查
npm run test:example   # 等价 moon test --target wasm-gc
npm run test           # 单元 + 集成测试（Vitest）
npm run test:unit      # 纯函数与 CLI 解析
npm run test:integration
npm run verify         # 等价 npm run test
```

## 许可证

[MIT](LICENSE)
