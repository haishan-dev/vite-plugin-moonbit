# TODO

> 来源：试点项目反馈（2026-12-01）。按优先级排序，P0 解决声明来源与编译器不一致的问题。

## P0 类型声明改为「官方 d.ts 优先」

**背景**

- 现状：插件用正则扫 `.mbt` / `.mbti` / `#export_name` 自行拼声明，和 MoonBit 编译器的实际输出可能漂移。
- 实测 moon 0.1.20261126：`moon build --target js` 会在 `_build/js/<profile>/build/<pkg>/` 下产出 `<pkg>.d.ts` 与 `moonbit.d.ts`，debug 和 release 都有；`--target wasm-gc` 不产出 d.ts。
- 结论：js 后端直接采用官方声明；wasm-gc 因官方不产出，保留最小生成，但输入改为 `moon info` 的 mbti，不再正则扫源码。

**调整**

1. js 后端：`ensurePackage` 成功后，从产物同目录读取 `<pkg>.d.ts`，聚合进 `moonbit-env.d.ts` 的 `declare module`。处理 `moonbit.d.ts` 的引用：复制一份到输出目录并改写 `import type ... from "./moonbit.d.ts"`。
2. wasm-gc：声明改由 `moon info` 生成的 `.mbti` 驱动，导出面仍限制为基础类型。
3. 删除 `dts.ts` 中 js 路径的自定义签名解析；保留 wasm-gc 的精简实现作为兜底。
4. 可选 CLI `moonc-vite dts`：语义是「构建 + 收集声明」，内部需要 `moon build --target js`；用于发布 lib 或 CI 前置。若 CI 固定先 build，可不做。
5. `bin` 命名为 `moonc-vite`（`moonc` 已被官方编译器占用）。

**风险与取舍**

- 官方 d.ts 把 struct 标为 `any`（如 `createUser(...): any`、`get_age(user: any)`），比现在的 opaque interface 更宽；以官方为准。
- `import type ... from "./moonbit.d.ts"` 带 `.d.ts` 扩展名，聚合时需改写并验证不同 TS 版本可解析。
- js 与 wasm-gc 的导出面不同，声明基准要跟随当前 backend。

**验收**

- [ ] js 后端的模块声明与 `_build/js/<profile>/build/<pkg>/<pkg>.d.ts` 一致（允许模块名包装）
- [ ] js 路径不再使用正则解析源码签名
- [ ] struct 参数/返回类型与官方 d.ts 一致
- [ ] wasm-gc 声明由 mbti 驱动，示例 typecheck 通过

## P1 dev 包级失效，替代整页刷新

**现状**：`.mbt` 变更后重建成功即失效所有虚拟模块并 `full-reload`，页面状态丢失。

**调整**

- 记录每个虚拟模块依赖的 `module/pkg`，只失效受影响的包。
- 先做可行性测量：包级失效后页面能否保持状态；收益不足则保留 `full-reload`。

**验收**

- [ ] 修改单包时只失效该包相关模块
- [ ] 给出与 `full-reload` 的体验对比结论，再决定是否默认开启

## P2 `pub(all) struct` 支持构造 DTO

**现状**：`collectOpaqueTypes` 把 `pub` 和 `pub(all)` 的 struct/enum 一律生成为不透明类型，TS 侧无法自然构造对象传给 MoonBit。

**约束**：不是 dts 模板问题。MoonBit `Array[T]` 在 JS 后端是 `{buf,len}`，struct 也不是普通 JS 对象，直接生成 interface 会导致 MoonBit 侧读不到数据。

**方向**

- 显式 `#external` / JsValue 桥接；或
- 为 `pub(all) struct` 生成配套 `toMoon/fromMoon` 适配函数。

**验收**

- [ ] 至少一种 DTO 在 TS 侧可构造并传入 MoonBit 且往返正确
- [ ] 明确文档说明复杂类型的边界

## P2 `moonc-vite test` 转发

**现状**：测试只能手动 `moon test`；部分测试运行器会扫描 `_build` 下的产物。

**调整**

- 增加 `moonc-vite test [--target ...]`，直接转发到 `moon test`。
- 文档建议测试运行器忽略 `_build`、`.mooncakes`。

**验收**

- [ ] `npm run test` 等价于 `moon test`
- [ ] 示例在 README 中给出统一入口

## 明确不做

- 插件内建 `MOONC_BACKEND` 环境变量：与 Vite `--mode` 语义重叠，保持由工程配置决定。
- 包管理器的 MoonBit 测试 transformer：维护两套生命周期，收益低。
- `mooncakes` 注册表依赖：当前版本只支持 `moon.mod` 声明 + 手写 wrapper 包。
