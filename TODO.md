# TODO

> 来源：试点项目反馈（2026-12-01）。按优先级排序，P0 解决声明来源与编译器不一致的问题。

## P0 类型声明改为「官方 d.ts 优先」

**背景**

- 现状：插件用正则扫 `.mbt` / `.mbti` / `#export_name` 自行拼声明，和 MoonBit 编译器的实际输出可能漂移。
- 实测 moon 0.1.20261126：`moon build --target js` 会在 `_build/js/<profile>/build/<pkg>/` 下产出 `<pkg>.d.ts` 与 `moonbit.d.ts`，debug 和 release 都有；`--target wasm-gc` 不产出 d.ts。
- 结论：js 后端直接采用官方声明；wasm-gc 因官方不产出，保留最小生成，但输入改为 `moon info` 的 mbti，不再正则扫源码。

**调整（已完成）**

1. js 后端：`ensurePackage` 成功后，从产物同目录读取 `<pkg>.d.ts`，内联进 `moonbit-env.d.ts` 的 `declare module`；`moonbit.d.ts` 作为全局 `declare namespace MoonBit` 注入一次，包声明里的 `MoonBit.*` 引用直接生效。
2. wasm-gc：声明由 `.mbti` 驱动（缺失时回退源码签名），导出面仍限制为基础类型。
3. js 路径不再使用正则解析源码签名；wasm-gc 保留精简实现作为兜底。
4. 类型生成时机：wasm-gc 在 `configResolved` 生成；js 在 `buildStart`、dev 首次构建完成后、以及每次 `ensurePackage` 成功后刷新。
5. 待办：可选 CLI `moonc-vite dts`（语义是「构建 + 收集声明」，需要 `moon build --target js`）；若 CI 固定先 build，可不做。`bin` 命名 `moonc-vite`（`moonc` 已被官方编译器占用）。

**风险与取舍**

- 官方 d.ts 把 struct 标为 `any`（如 `createUser(...): any`、`get_age(user: any)`），比原来的 opaque interface 更宽；以官方为准。
- js 与 wasm-gc 的导出面不同，声明基准跟随当前 backend（`auto` 按客户端 wasm-gc 处理）。

**验收**

- [x] js 后端的模块声明与 `_build/js/<profile>/build/<pkg>/<pkg>.d.ts` 一致（已验证 hello_mbt / markdown_lib）
- [x] js 路径不再使用正则解析源码签名
- [x] struct 参数/返回类型与官方 d.ts 一致（`any`）
- [x] wasm-gc 声明由 mbti 驱动，示例 typecheck 通过

## P1 dev 包级失效，替代整页刷新

**现状（已实现）**：`.mbt` 变更后由 `hotUpdate` 等待重建，只失效内容变化的包，并把受影响的虚拟模块节点返回给 Vite 做 HMR 传播；只有 Vite root 外的本地依赖模块仍走重建 + 整页刷新。

**实现**

- `BuildEventInfo` 增加 `changedPackages`，记录本次真正变化的包。
- `hotUpdate` 内重建并计算变化包，按包失效 `api/url/raw/env` 虚拟模块，返回节点。
- 实测：修改 `hello_mbt` 后发出 `js-update /src/App.tsx`，不再主动 `full-reload`；无 HMR 边界时由 Vite 自动回退刷新。

**验收**

- [x] 修改单包时只失效该包相关模块
- [x] 实测确认发出 `js-update`（编辑 `hello.mbt` → `/src/App.tsx`）

## P2 `pub(all) struct` 支持构造 DTO

**现状**：`collectOpaqueTypes` 把 `pub` 和 `pub(all)` 的 struct/enum 一律生成为不透明类型，TS 侧无法自然构造对象传给 MoonBit。

**约束**：不是 dts 模板问题。MoonBit `Array[T]` 在 JS 后端是 `{buf,len}`，struct 也不是普通 JS 对象，直接生成 interface 会导致 MoonBit 侧读不到数据。

**方向**

- 显式 `#external` / JsValue 桥接；或
- 为 `pub(all) struct` 生成配套 `toMoon/fromMoon` 适配函数。

**验收**

- [ ] 至少一种 DTO 在 TS 侧可构造并传入 MoonBit 且往返正确
- [ ] 明确文档说明复杂类型的边界

## P2 `moonc-vite test` 转发（已完成）

**调整**

- 新增 `src/cli.ts` 与 bin `moonc-vite`，`moonc-vite test [--root <dir>] [args...]` 在最近的 `moon.mod` 目录执行 `moon test` 并原样转发参数。
- 示例增加 `npm run test`（`--target wasm-gc`）。

**验收**

- [x] `npm run test` 等价于 `moon test`
- [x] 示例在 README 中给出统一入口

## 明确不做

- 插件内建 `MOONC_BACKEND` 环境变量：与 Vite `--mode` 语义重叠，保持由工程配置决定。
- 包管理器的 MoonBit 测试 transformer：维护两套生命周期，收益低。
- `mooncakes` 注册表依赖：当前版本只支持 `moon.mod` 声明 + 手写 wrapper 包。
