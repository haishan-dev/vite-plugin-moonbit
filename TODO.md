# TODO

> 来源：试点项目反馈与「像写 TypeScript 一样开发」的目标评审（2026-12-01）。
> 已完成项保留为记录，未完成项按 P0/P1/P2 排序。

## 已完成

### 类型声明改为「官方 d.ts 优先」

- js 后端：从 `_build/js/<profile>/build/<pkg>/<pkg>.d.ts` 读取官方声明，内联进 `moonbit-env.d.ts`；`moonbit.d.ts` 作为全局 `MoonBit` 命名空间注入一次。
- wasm-gc：由 `.mbti` 驱动，缺失时回退源码签名，导出面限制在基础类型。
- 验收：js 声明与官方产物一致；wasm-gc 示例 typecheck 通过。

### dev 按包失效

- `hotUpdate` 等待重建，只失效内容变化的包，并返回节点给 Vite 做 HMR 传播。
- 变化判断采用「重建前后产物 hash 对比」；同一模块并发 `hotUpdate` 共享一次重建，避免空构建覆盖变化结果。
- 实测：修改 `hello.mbt` 后发出 `js-update /src/App.tsx`；无 HMR 边界时由 Vite 回退刷新。

### `moonc-vite test`

- `moonc-vite test [--root <dir>] [args...]` 在最近的 `moon.mod` 执行 `moon test` 并转发参数。

---

## P0

### 1. js 后端解除 `foreign_library + #export_name` 限制

**现状**：两种后端共用同一套 import 约束，js 后端也必须建 `foreign_library` 并手写 `#export_name`。

**方向**：按后端区分能力。

- `js`：MoonBit 的 JS 产物本身导出 `pub` 函数，官方 `.d.ts` 也已列全，允许直接 import 普通包。
- `wasm-gc`：保留 `foreign_library + #export_name`，wasm 边界需要显式导出。

**验收**

- [ ] js 后端可直接 import 一个没有 `#export_name` 的 `pub fn`
- [ ] wasm-gc 仍对缺少导出名的包给出可操作错误
- [ ] README 明确两种后端的 import 约束差异

### 2. struct 提供可选的强类型出口

**现状**：官方 `.d.ts` 把 `struct` 标为 `any`，TS 侧无法构造 DTO，也失去字段类型。

**约束**：不能直接生成 interface——`Array[T]` 在 JS 后端是 `{buf,len}`，struct 布局也不是普通对象。

**方向**：`types: { adapters: true }` 时，为 `pub(all) struct` 生成 TS interface + `toJs/fromJs` 适配函数，由 MoonBit 侧实现字段读写。

**验收**

- [ ] 至少一种 DTO 在 TS 侧可构造、传入 MoonBit 并往返正确
- [ ] 默认关闭，不增加常规构建负担
- [ ] 文档说明复杂类型的边界与代价

### 3. `moonc-vite dts` CLI

**背景**：`js` 声明需要等 `moon build` 产出，`tsc` / IDE / CI 在 Vite 启动前拿不到类型。

**方向**：新增 `moonc-vite dts [--root <dir>] [--out-file <path>]`，语义是「执行一次 js 构建 + 收集声明」，复用插件内的 `writeTypes` 逻辑。

**验收**

- [ ] 全新 clone 后不启动 Vite，执行 `moonc-vite dts` 即可通过 `tsc --noEmit`
- [ ] CLI 与插件生成的声明完全一致
- [ ] 示例提供 `npm run dts`

### 4. mooncakes 依赖可直接使用

**现状**：只支持 `package.json` 中的本地模块；引入第三方库必须手写包装包。

**方向（二选一）**

- 从 `moon.mod` / `.mooncakes` 发现依赖包，允许直接 import；
- 或 `moonbit.dependencies` 接受 registry 名，插件解析到本地缓存。

**验收**

- [ ] 示例直接 import 一个 mooncakes 库的 `foreign_library` 包，无需手写 wrapper
- [ ] 缺包 / 版本不匹配时给出可操作错误

## P1

### 1. Vite root 外模块的 HMR

**现状**：root 外的本地依赖模块仍走重建 + 整页刷新。

**方向**：通过 `/@fs` 与同一套按包失效逻辑处理；需要 `server.fs.allow` 已覆盖模块根。

**验收**

- [ ] 编辑 root 外 `.mbt` 时发出 `js-update`，不再主动整页刷新

### 2. 预构建与批量编译

- opt-in `prebuild`：启动时预热已声明的包，避免首屏逐个构建。
- 一次 `moon build` 传多个包；不同模块之间并行构建。
- 与 Vite `server.warmup` 对齐，文档给出推荐配置。

**验收**

- [ ] 首屏只触发一次 `moon build`（单模块多包场景）
- [ ] 多模块项目并行构建，总耗时明显下降

### 3. 每环境 backend 配置

**现状**：`backend: 'auto'` 隐式决定客户端 wasm-gc、SSR js。

**方向**：支持 `backend: { client: 'wasm-gc', ssr: 'js' }`，与 Vite Environment API 对齐。

**验收**

- [ ] 同一配置下 client 与 SSR 各自产出正确后端
- [ ] `auto` 保持兼容

### 4. 诊断与工具链检查

- 错误 overlay 中给出可点击的 `file:line:col`。
- 启动时校验 `moon` 版本、目标支持、`supported_targets`。
- 增加 `moonc-vite doctor`，输出工具链与模块状态。

### 5. Vitest 集成

- 给出在 Vitest 中使用插件的示例。
- 确认虚拟模块可用，必要时提供 `optimizeDeps.exclude` / `ssr.noExternal` 配置建议。

## P2

### 1. 细粒度 HMR 与状态保留

MoonBit 一个包就是一个编译单元，包内任何变化都会让整个模块失效。要做到组件级更新，需要包级切分 + 状态桥接，成本高、收益有限，暂不推进。

### 2. SSR 使用 wasm-gc

Node 不支持 js-string builtins，短期内不可行；`js` 后端已覆盖该场景。

### 3. wasm source map

工具链不产出，插件单方面无法补齐。

## 明确不做

- 自动为任意 MoonBit 包生成 wrapper：ABI 与类型映射不可控，手写 `foreign_library` 更可靠。
- 插件内解析源码生成类型声明：已由官方 `.d.ts` 取代，不再走回头路。
- 插件内建 `MOONC_BACKEND` 环境变量：与 Vite `--mode` 语义重叠。
- 包管理器的 MoonBit 测试 transformer：维护两套生命周期，收益低。
