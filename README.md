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
vite-moonc/                        # 仓库根 = npm 包 @haishan-dev/vite-plugin-moonbit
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
npm run dev            # 启动 examples/vite-react-moonbit（默认 js 后端）
npm run build:js       # 示例切到 js
npm run build:wasm-gc  # 示例切到 wasm-gc
# npm run build:wasm   # 线性内存后端，P2 暂未实现
npm run typecheck      # 插件类型检查
npm run typecheck:example
npm run verify         # 示例项目自动化验收
```

backend 也可用统一参数切换（`dev` / `preview` 同理，把 `build` 换成对应命令）：

```bash
npm run build:wasm-gc                        # 推荐：脚本内置 target
npm run build -- wasm-gc                     # 位置参数
npm run build -- -- --moonbit.target wasm-gc # 显式 flag（npm 12 需要两个 --）
```

MoonBit 模块根就是 `examples/vite-react-moonbit`（模块名 `itang/hello_lib`，`source = "src"`），包位于 `src/hello_mbt`。示例把 `moonbit-env.d.ts` 生成到 `src/`，由 tsconfig 的 `include: ["src"]` 自动纳入。

## 前置要求

- Node.js >= 20.19
- MoonBit 工具链（`moon`）>= 0.1.20261126，需支持 `moon build --output-json`
- 浏览器端 wasm 目标需要支持 JS String Builtins 的运行时（Chrome 131+）；Node/SSR 请使用 `js` 后端
