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

MoonBit 模块从 `moon.work` / `moon.mod` 自动发现，不需要在 `package.json` 中声明。

- 单模块：Vite root 放在模块根目录（或其子目录）即可，无需配置。
- Workspace：添加 `moon.work` 列出成员；`"."` 表示 workspace 根目录本身也是模块：

```toml
members = [".", "./mod_greeter"]
```

- Vite root 之外（或默认搜索根覆盖不到）的模块，用 `roots` 显式列出，路径相对 Vite root：

```ts
moonbit({ roots: ['.', '../shared'] })
```

每个 root 会向上查找 `moon.work` / `moon.mod`，查找边界是最近的 `.git` 仓库根。随后按 `<module>/<package>` 直接 import：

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

## 模块识别流程

插件在 Vite 启动时解析一次模块：

```text
options.roots（默认 ['.']，相对 Vite root）
        │
        ▼
解析每个 root，并按模块目录合并结果
        │
        ▼
逐个 root 向上查找，边界为最近的 .git 仓库根
        │
        ├─ 找到 moon.work
        │     ├─ 解析 members = [".", "./mod_a", ...]
        │     ├─ 每个成员目录必须包含 moon.mod
        │     ├─ "." 表示 workspace 根目录本身也是模块
        │     ├─ 最近的 moon.mod 不存在、就是 workspace 根、或是某个成员？
        │     │     └─ 是 → 注册全部成员；moon build cwd = workspace 根
        │     └─ 否 → 回退到最近的 moon.mod
        │
        ├─ 否则找到 moon.mod
        │     └─ 注册单个模块；moon build cwd = 模块根
        │
        └─ 都没有
              └─ 报错并给出实际搜索范围
```

| 场景 | 结果 | 构建 cwd |
| --- | --- | --- |
| 只有 `moon.mod` | 单个模块 | 模块根 |
| 有 `moon.work`，最近的 `moon.mod` 是成员 | 全部成员 | workspace 根 |
| 有 `moon.work`，最近的 `moon.mod` 不是成员 | 仅该模块 | 模块根 |
| `members` 包含 `"."` | workspace 根也是模块 | workspace 根 |
| workspace 根有 `moon.mod` 但 `"."` 未列出 | 跳过根模块并给出警告 | workspace 根 |
| 边界内没有 `moon.work` / `moon.mod` | 报错 | — |

重复的模块目录会合并；同一个模块既可作为 workspace 成员、又可作为独立 root 被发现时，优先使用 workspace 构建根。

import 时按最长模块名前缀惰性解析：

```text
import "demo/greeter/greeter"
        │
        ▼
匹配最长的模块名前缀
        │
        ├─ 只有模块名 → 根包：<source>/moon.pkg
        └─ <module>/<pkg> → <source>/<pkg>/moon.pkg
                │
                ▼
        pkgtype(kind: "foreign_library")？
                ├─ 否 → 报错
                └─ 是 → 在所属 unit 的 cwd 下按需执行 moon build
```

`<source>` 是 `moon.mod` 的 `source` 字段，默认 `"."`。

## 工作原理

- import 匹配到已发现的 MoonBit 模块包时，插件执行 `moon build --target <backend>`，并通过 `--output-json` 记录产物路径；workspace 在 workspace 根构建，所有成员共享一份 `_build`。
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
| `roots` | `['.']` | 候选工程根（相对 Vite root）；每个根向上查找 `moon.work` / `moon.mod` |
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
- `js` 的声明来自 MoonBit 官方 `.d.ts`；`wasm-gc` 的声明来自 `.mbti`，只覆盖保守的基础类型子集，复杂 struct/enum 签名尚未完整建模。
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

示例仅存在于仓库中，不随 npm 包发布。

| 示例 | 覆盖场景 |
| --- | --- |
| [vite-react-moonbit](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-react-moonbit) | 单模块；根包、子包、mooncakes 包装包、React UI |
| [vite-moonbit-workspace](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-moonbit-workspace) | `moon.work`，`"."` 根模块 + 成员模块 |
| [vite-moonbit-roots](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-moonbit-roots) | 多 `roots`；引入主模块树之外的模块 |
| [vite-rabbita-moonbit](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-rabbita-moonbit) | [Rabbita](https://github.com/moonbit-community/rabbita) 计数器；通过 `foreign_library` 包装由 TS 挂载，仅 js backend |

本仓库的开发命令：

```bash
npm install                                     # 通过 prepare 自动编译 dist/
npm run dev                                     # 先构建插件，再启动单模块示例（js）
npm run dev:wasm-gc -w vite-moonbit-workspace   # workspace 示例（wasm-gc）
npm run build:js -w vite-moonbit-roots          # 多 roots 示例
npm run build                                   # 仅重新编译 dist/
npm run typecheck                               # 插件类型检查
npm run typecheck:test                          # 测试代码类型检查
npm run lint                                    # oxlint（correctness / suspicious / perf）
npm run lint:fix                                # 应用 oxlint 自动修复
npm run test                                    # 单元 + 集成测试（Vitest）
npm run verify                                  # lint + 完整测试
```

## 从 0.0.4 升级

- `package.json` 的 `moonbit.dependencies` 不再读取。改用 `moon.work`，或用 `roots` 指向模块目录。
- `projectRoot` 由 `roots` 取代；默认 `roots: ['.']` 仍会向上查找 `moon.mod`。
- 本版本中，`vite dev` 运行期间修改 `moon.work` 成员需要重启 dev server。

## 许可证

[MIT](LICENSE)
