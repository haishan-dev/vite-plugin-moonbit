# @haishan-dev/vite-plugin-moonbit

让 MoonBit 像 TypeScript 一样参与 `vite dev` / `vite build` 的 Vite 插件：同一份前端工程里混用 `.ts/.tsx` 与 `.mbt`，构建时把 MoonBit 产出为 **js / wasm（线性内存）/ wasm-gc**。当前已实现 `js` 与 `wasm-gc`，线性 `wasm` 为 P2 规划项。

设计文档：[docs/vite-plugin-moonc-design.md](docs/vite-plugin-moonc-design.md)

## 安装

```bash
npm i -D @haishan-dev/vite-plugin-moonbit
```

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import moonc from '@haishan-dev/vite-plugin-moonbit'

export default defineConfig({
  // 默认 backend 为 js；需要 wasm 时传 { backend: 'wasm-gc' }
  plugins: [moonc()],
})
```

## 依赖与 import

`package.json` 的 `moonbit.dependencies` 只登记**本地** MoonBit 模块（不是 npm 依赖）：

```json
{
  "moonbit": {
    "dependencies": {
      "itang/hello_lib": "local:."
    }
  }
}
```

业务代码按 `<module>/<pkg>` 直接 import，插件按当前 backend 构建对应产物：

```ts
import { render } from 'itang/hello_lib/markdown_lib'
```

- 目标包必须是 `foreign_library` 且有 `#export_name`，才会产出可 import 的模块。
- mooncakes 依赖（如 `riantr/moonbit_markdown`）在 `moon.mod` 中声明，再用一个本地 `foreign_library` 包装包暴露需要的 API，例如示例里的 `src/markdown_lib`。

## 仓库结构

```
vite-plugin-moonbit/               # 仓库根 = npm 包 @haishan-dev/vite-plugin-moonbit
├─ src/                            # 插件源码（TS）
├─ dist/                           # tsc 产物（git 忽略）
├─ docs/                           # 设计文档
└─ examples/
   └─ vite-react-moonbit/          # Vite + TS + React + MoonBit 测试项目；moon.mod 在根，source = "src"
      └─ src/
         └─ hello_mbt/             # MoonBit 包 itang/hello_lib/hello_mbt（foreign_library）
```

## 快速开始

```bash
npm install
npm run build          # 编译插件到 dist/
npm run dev            # 启动示例（默认 js 后端）
npm run build:js       # 示例构建 js
npm run build:wasm-gc  # 示例构建 wasm-gc
npm run typecheck      # 插件类型检查
npm run typecheck:example
npm run test:example   # 等价 moon test --target wasm-gc
npm run verify         # 示例项目自动化验收
```

MoonBit 模块根就是 `examples/vite-react-moonbit`（模块名 `itang/hello_lib`，`source = "src"`），包位于 `src/hello_mbt`；`moonbit-env.d.ts` 生成到 `src/`，由 tsconfig 的 `include: ["src"]` 自动纳入。

## CLI 与热更新

- `moonc-vite test [--root <dir>] [args...]`：在最近的 `moon.mod` 目录执行 `moon test`，参数原样转发；仓库内可用 `npm run test:example`。
- dev 下修改 `.mbt` 会按包失效虚拟模块并返回 Vite HMR 更新；没有 HMR 边界时由 Vite 自动回退整页刷新。Vite root 外的本地依赖模块仍走重建 + 整页刷新。

## Backend 切换

插件支持 `js` / `wasm-gc`（线性 `wasm` 暂未实现），默认 `js`。一次构建只产出一种后端，输出到 `dist/<backend>`：

| backend | 产物 | 适用场景 |
| --- | --- | --- |
| `js`（默认） | 纯 JS，无 `.wasm` | 所有环境，含 Node/SSR |
| `wasm-gc` | `.wasm` + 加载器 | 浏览器，需 JS String Builtins（Chrome 131+） |

示例工程直接用 Vite 原生命令，通过 `--mode` 选择后端；`vite.config.ts` 把 `mode` 映射为 `backend`，`MOONC_BACKEND` 环境变量优先级更高。

```bash
npm run build           # js（默认）→ dist/js
npm run build:js        # vite build --mode js
npm run build:wasm-gc   # vite build --mode wasm-gc

npm run dev             # vite（js）
npm run dev:wasm-gc     # vite --mode wasm-gc

npm run preview         # vite preview（js）
npm run preview:wasm-gc # vite preview --mode wasm-gc
```

也可以直接设环境变量。注意 Windows 下 npm 脚本走 cmd，不支持 `MOONC_BACKEND=wasm-gc npm run build` 这种 POSIX 写法，PowerShell 里要分开写：

```powershell
$env:MOONC_BACKEND='wasm-gc'; npm run build
```

注意事项：

- 插件配置为 `moonc({ backend: 'js' | 'wasm-gc' | 'auto' })`；`auto` 表示客户端 wasm-gc、SSR/Node 用 js，未设置时默认 `js`。
- 示例的验收脚本在 `examples/vite-react-moonbit/verify.mjs`，对应 `npm run verify`。

## 前置要求

- Node.js >= 20.19
- MoonBit 工具链（`moon`）>= 0.1.20261126，需支持 `moon build --output-json`
- 浏览器端 wasm 目标需要支持 JS String Builtins 的运行时（Chrome 131+）；Node/SSR 请使用 `js` 后端
