# Vite 中的 MoonBit 插件：架构与设计（v0.1 设计稿）

> 状态：设计完成，**本轮不写实现**
> 适用仓库：`itang/vite-moonc`（MoonBit 模块根 = 仓库根）
> 目标读者：实现工程师（L3/L4）、架构验收人
> 实测环境：Windows 11 / PowerShell 5.1 / `moon 0.1.20261126 (ccd306a 2026-11-26)` / `node v26.13.0` / `npm 12.2.3`
>
> 命名更新：npm 包已定为 **`@haishan-dev/vite-plugin-moonbit`**，仓库为 `git@github.com:haishan-dev/vite-plugin-moonbit.git`。本文中保留的 `vite-plugin-moonc` 为早期设计名，日志前缀已改为 `[vite-plugin-moonbit]`。
>
> 实现差异（以 README 为准）：`options.packages` 与 `virtual:moonbit/<pkg>` 旧 API 已移除；包通过包名裸 import（`<module>/<pkg>`）按需构建。本地模块来源已从 `package.json` 改为 `moon.work` / `moon.mod` 自动发现，选项 `projectRoot` 已被 `roots` 取代；本文其余章节保留为历史设计。

---

## 0. 本轮范围

| 项目 | 本轮是否做 |
| --- | --- |
| 插件形态、配置项、虚拟模块协议 | 设计（本文档） |
| dev / build 两条链路的处理方式 | 设计（本文档） |
| wasm / js 产物目标如何切换 | 设计（本文档） |
| 与 `moon.mod` / `cmd/` / `packages/` / `justfile.nu` 的衔接 | 设计（本文档） |
| Vite + TS + React + MoonBit 测试项目 | 规划（结构与验证方式，本文档第 12 章） |
| 交接说明与验收标准 | 本文档第 14、15 章 |
| 插件代码、测试项目代码 | **不做**，交由实现阶段 |

---

## 1. 目标与非目标

### 1.1 目标

让 MoonBit 在 Vite 里获得与 TypeScript 接近的开发体验：

1. `vite dev` 同时支持 `.ts/.tsx` 与 `.mbt`，修改 MoonBit 源码后自动重编译并刷新页面；
2. `vite build` 同时处理 TS 与 MoonBit，并把 MoonBit 产出为 **wasm** 或 **js** 两种目标之一；
3. 产物目标通过配置切换，不需要手工改 `moon.pkg` / 手工拷贝产物；
4. TS 侧 `import` MoonBit 函数时**有类型**（由 `.mbti` 生成 `.d.ts`），无 `any` 强转；
5. 与现有 MoonBit 工具链（`moon build`、`_build`、`justfile.nu` 任务）复用而非重造。

### 1.2 非目标

- 不做 MoonBit 语言服务（语法高亮/补全走官方 `moonbit-lsp` / IDE 插件）；
- 不做 `native` / `llvm` 后端；
- 不做 MoonBit 自身的测试运行器（`moon test` 保持原样）；
- 不做细粒度 HMR（MoonBit 产物是整体重链接的，页面级刷新即可，理由见 §7.5）；
- 不改造 `cmd/vite_moonc` 的 MoonBit CLI 逻辑（只预留衔接点，见 §10.6）。

---

## 2. 现状勘查与实测结论（设计的事实依据）

以下结论全部来自本机实测，命令与关键输出见附录 A。实现时请以这些事实为准，不要凭记忆猜 `_build` 路径。

### 2.1 仓库结构（重构后：插件在根，MoonBit 收进 examples）

```
vite-moonc/                        # 仓库根 = npm 包 vite-plugin-moonc（插件本体）
├─ package.json                    # name: vite-plugin-moonc；workspaces: ["examples/*"]
├─ tsconfig.json / tsconfig.build.json
├─ src/                            # 插件源码（index/options/workspace/moon-cli/scheduler/virtual/dts/logger）
├─ dist/                           # tsc 产物（git 忽略）
├─ docs/vite-plugin-moonbit-design.md
└─ examples/
   ├─ moonbit/                     # MoonBit 模块根（原仓库根内容整体下移）
   │  ├─ moon.mod                  # name = "itang/vite-moonc"，source = "."，依赖 moonbitlang/x
   │  ├─ cmd/vite_moonc/           # MoonBit 可执行 CLI（pkgtype executable，supported_targets +js+wasm+wasm-gc+native）
   │  ├─ packages/vite_moonc_lib/  # foreign_library，导出 hello/createUser/get_name/get_age（#export_name）
   │  ├─ main.ts                   # MoonBit CLI 手动验证脚本
   │  ├─ justfile.nu               # nu 任务入口（main run / run:js / test / fmt / check / web:*）
   │  └─ _devops/nushell/lib/tasks.nu
   └─ vite-react-moonbit/          # 测试项目（Vite + TS + React），projectRoot 指向 ../moonbit
```

> 设计稿初版把插件放在 `plugins/vite-plugin-moonc`；按「插件即产品、MoonBit 即示例」的定位调整为**插件占据仓库根、MoonBit 相关全部收进 `examples/moonbit`**。下文所有 `packages/...`、`cmd/...`、`justfile.nu` 均相对 `examples/moonbit`。

关键点：`examples/moonbit/packages/vite_moonc_lib/moon.pkg` 已经是 `pkgtype(kind: "foreign_library")`，且带
`options(link: { "wasm-gc": { "use-js-builtin-string": true } })`，并用 `#export_name(...)` 导出函数。
**这正是插件需要的产物形态**，因此测试项目可以直接复用它，无需新写 MoonBit 业务代码。

### 2.2 产物事实表

| 目标 | 命令 | 实测产物 | JS 侧可用性 |
| --- | --- | --- | --- |
| js (debug) | `moon build --target js packages/vite_moonc_lib` | `_build/js/debug/build/packages/vite_moonc_lib/vite_moonc_lib.js`（5,256 B） | **纯 ESM**，末尾 `export { ...hello as hello, ...createUser as createUser, ... }`，无 `import` 依赖，浏览器可直接用 |
| js (release) | `moon build --target js --release ...` | `_build/js/release/build/.../vite_moonc_lib.js` | 同上 |
| wasm-gc (debug) | `moon build --target wasm-gc packages/vite_moonc_lib` | `.../_build/wasm-gc/debug/build/packages/vite_moonc_lib/vite_moonc_lib.wasm`（10,754 B）+ `.wasm.map` | 需按 JS String Builtins 提案实例化，见 §2.3 |
| wasm-gc (release) | `moon build --target wasm-gc --release ...` | `_build/wasm-gc/release/.../vite_moonc_lib.wasm` | 同上 |
| wasm（线性内存） | `moon build --target wasm packages/vite_moonc_lib` | `_build/wasm/debug/.../vite_moonc_lib.wasm`（19,551 B） | 导出 4 个函数，**未导出 memory**，字符串无 glue，见 §2.4 |
| executable 的 js | `moon build --target js cmd/vite_moonc` | `_build/js/debug/build/cmd/vite_moonc/vite_moonc.js`（519 KB） | IIFE 形式，`import { readFileSync } from "node:fs"`，**不可用于浏览器** |

结论 1：**只有 `foreign_library` 包才会产出可复用的独立产物**。`library` 包在 `--target js` / `--target wasm-gc` 下只产出 `.core` / `.mi`（实测 `moon new` 的空白 library 包无任何 `.js`/`.wasm` 输出）。
结论 2：**`executable` 包不能进浏览器**，因为会引入 `node:*` 内置模块并把 `main` 打成 IIFE。插件必须在配置阶段拒绝这种包用于浏览器环境。

### 2.3 wasm-gc 产物的真实加载契约（实测）

`moon.pkg` 里 `use-js-builtin-string: true` 时，wasm 模块的 import/export 实测如下：

```
imports:
  module="_"            name="Hello, 世界 "      kind=global (ref const)   ← 字符串字面量，imported string constants
  module="_"            name=", len = "          kind=global (ref const)
  ...
  module="wasm:js-string" name="length"          kind=function
  module="wasm:js-string" name="charCodeAt"      kind=function
  module="wasm:js-string" name="fromCharCodeArray" kind=function
exports: get_age, get_name, createUser, hello
```

正确加载方式（官方博客与 MDN 一致，第三个参数是编译选项）：

```js
WebAssembly.instantiateStreaming(fetch(url), importObject, {
  builtins: ["js-string"],
  importedStringConstants: "_",   // 必须与 moon.pkg 的 imported-string-constants（默认 "_"）一致
})
```

实测补充（重要约束）：

- `node v26.13.0` **不支持**上述第三个参数：用 `WebAssembly.instantiate(mod, {}, {builtins:["js-string"], ...})` 会报
  `LinkError: Import #0 "_" ... imported global does not match the expected type`（V8 只暴露了 `--experimental-wasm-stringref` / `--experimental-wasm-imported-strings-utf8`，试过仍失败）。手工构造 `new WebAssembly.Global({value:"externref"})` 也不行，因为导入的是具体 GC 类型 `(ref N) const`，JS API 无法构造。
- 浏览器侧（Chrome 131+ 起默认支持 JS String Builtins + imported string constants）是可行路径。
- 因此：**wasm 目标只保证浏览器（客户端）可用；Node/SSR 必须回退到 js 目标**。这是 §9 中 `backend: 'auto'` 的决策依据。

`wasm-gc` 产物的字符串与 JS `string` 直接互通（`hello("Web")` 返回 JS 字符串），这正是选它作为 `wasm` 默认实现的原因。

### 2.4 线性 wasm（`--target wasm`）的差距

- 实测导出只有 4 个业务函数，**没有 `memory` 导出**；
- 字符串按 `moonbit_string_t`（带长度头的 UTF-16 数组指针）传递，JS 侧必须自己实现内存读写。
- `moon.pkg` 的 `link.wasm` 支持 `export-memory-name` 才能拿到内存导出（schema 已确认，见附录 B）。

结论：线性 wasm 需要额外的字符串/内存编组层，属于 P2（可选），且要求用户显式配置 `export-memory-name`。默认的 `backend: 'wasm'` 一律映射到 **wasm-gc**。

### 2.5 `moon build` 的机器可读契约（实测）

```
$ moon build --target js --release --output-json packages/vite_moonc_lib
{"$message_type":"artifact","package":"itang/vite-moonc/packages/vite_moonc_lib",
 "target_backend":"js","path":"D:\\test\\t1201\\vite-moonc\\_build\\js\\release\\build\\packages\\vite_moonc_lib\\vite_moonc_lib.js"}
```

编译错误（往包内放一个语法错误的 `.mbt`）时 stdout 输出：

```
{"$message_type":"diagnostic","level":"error","error_code":4074,"path":"D:\\...\\_tmp_bad.mbt",
 "loc":"1:4-1:10","message":"Missing type annotation for the return value.","context":"1 |fn broken( -> Int {\n"}
{"$message_type":"diagnostic","level":"error","error_code":3002,...}
moon : Failed with 1 warnings, 3 errors.
```

- JSON 走 **stdout**；`Finished.` / `Error: failed to run build...` / INFO 日志走 **stderr**；
- 设置 `NO_COLOR=1` 且 `RUST_LOG=error` 可去掉 ANSI 与 INFO 噪音（实测有效）；
- 失败时进程退出码非 0。
- `moon build [PATH]...` 支持一次传多个包路径，因此一次编译可覆盖全部配置包。
- `moon build` 可选 `--target-dir <dir>`，可把 `_build` 重定位（设计为可选能力，见 §10.4）。

**结论：插件必须以 `--output-json` 的 `artifact` 消息作为唯一产物发现机制，禁止拼接 `_build` 路径。**

### 2.6 版本能力依赖

| 能力 | 最低要求 | 缺失时的表现 |
| --- | --- | --- |
| `moon.pkg` 新格式 + `pkgtype(kind: ...)` | 0.1.2026xxxx（本机实测版本支持） | 旧仓库可能只有 `moon.pkg.json`，需提示 `moon fmt` 迁移 |
| `moon build --output-json` | 同上 | 无 JSON 契约，插件无法工作 |
| `#export_name` | 同上 | 只能回退到已废弃的 `link.*.exports` |
| `--target wasm-gc` | 同上 | 无 wasm 目标 |

插件启动时执行一次 `moon version`，低于期望只 warn，不阻塞；缺少 `--output-json` 则在首次构建失败时给出可操作提示。

---

## 3. 关键设计决策（ADR）

| 编号 | 决策 | 理由 | 备选与放弃原因 |
| --- | --- | --- | --- |
| D1 | 用 `moon build --output-json` 的 artifact 事件定位产物 | 稳定、跨平台、不依赖 `_build` 布局；已被 §2.5 实测 | 启发式 `find _build -name *.js`：随版本/`--target-dir` 变化即失效（社区 `@rabbita/vite` 用的就是 find，脆弱） |
| D2 | 统一入口是虚拟模块 `virtual:moonbit/<pkgPath>` | 与 `moon.mod` 的包路径一一对应；TS 侧 import 语义清晰；可在 `load` 里按环境生成不同代码 | 用相对路径 import `_build/...`：路径泄露、dev/build 目录不同、无类型 |
| D3 | `backend: 'wasm'` 映射到 **wasm-gc**；线性 wasm 单独命名 `wasm-linear` | wasm-gc 的 `String` 与 JS `string` 直接互通，浏览器开箱即用 | 直接暴露 `--target wasm`：需自研字符串编组与内存导出（§2.4），体验差 |
| D4 | dev 用 debug 产物，build 用 release 产物 | 与社区惯例一致；dev 构建快、报错信息全 | dev 用 release：增量慢、调试难 |
| D5 | 客户端默认 wasm，SSR/Node 自动切 js | Node 无法实例化 js-string wasm（实测 §2.3） | SSR 强行 wasm：直接 LinkError |
| D6 | 类型从 `pkg.generated.mbti` + 源码 `#export_name` 生成 ambient `.d.ts` | `.mbti` 是编译器产物，类型权威；`#export_name` 决定运行时导出名 | 手工维护 `.d.ts`：漂移；从 JS 反推类型：拿不到 TS 类型 |
| D7 | dev 变更走「重编译 + 整页刷新」 | MoonBit 产物是整体重链接，模块级热替换不成立 | 细粒度 HMR：需要编译器支持，超出范围 |
| D8 | 插件不向用户仓库写产物（除 `node_modules/.vite-moonc` 与生成的 `moonbit-env.d.ts`） | 保持 `_build` 由 moon 独占，避免污染 | 复制到 `public/`：难以 hash、易过期 |

---

## 4. 总体架构

### 4.1 分层

```
┌──────────────────────────── Vite（dev server / build）────────────────────────────┐
│  plugin: vite-plugin-moonc                                                        │
│  ┌──────────────┐  ┌───────────────┐  ┌────────────────┐  ┌──────────────────┐   │
│  │ 配置解析/校验 │  │ 虚拟模块协议   │  │ 构建调度器       │  │ 类型生成器        │   │
│  │ ConfigResolver│  │ ModuleBuilder │  │ BuildScheduler │  │ DtsEmitter       │   │
│  └──────┬───────┘  └──────┬────────┘  └───────┬────────┘  └────────┬─────────┘   │
│         │                 │                   │                    │             │
│         ▼                 ▼                   ▼                    ▼             │
│  ┌──────────────────────────────────────────────────────────────────────────┐   │
│  │ MoonWorkspace：moon 根发现、包元数据（moon.mod/moon.pkg）、产物索引        │   │
│  └──────────────────────────────────┬───────────────────────────────────────┘   │
└─────────────────────────────────────┼───────────────────────────────────────────┘
                                      ▼
                         ┌──────────────────────────┐
                         │ MoonCLI：spawn(moon build│
                         │ --output-json ...)       │
                         └────────────┬─────────────┘
                                      ▼
                 _build/<backend>/<profile>/build/<pkg>/<name>.{js,wasm}
```

### 4.2 目录结构

```
vite-moonc/                          # 仓库根 = npm 包 vite-plugin-moonc
├─ package.json                      # name: vite-plugin-moonc, type: module, peerDeps: vite>=6
│                                    # workspaces: ["examples/*"]
├─ tsconfig.json                     # 只做类型检查
├─ tsconfig.build.json               # 输出 dist/*.js + dist/*.d.ts
├─ src/
│  ├─ index.ts                       # 插件工厂 moonc()，组装各子模块
│  ├─ options.ts                     # MooncOptions 类型 + normalizeOptions + 校验
│  ├─ workspace.ts                   # 找 moon.mod、解析 moon.pkg、包元数据缓存
│  ├─ moon-cli.ts                    # spawn moon build、解析 artifact/diagnostic JSON
│  ├─ scheduler.ts                   # 串行/防抖/generation/错误保留
│  ├─ virtual.ts                     # 虚拟模块 id 协议、代码模板、资源 URL 策略
│  ├─ dts.ts                         # mbti → .d.ts
│  └─ logger.ts                      # 统一前缀与诊断格式化
├─ docs/
└─ examples/
   ├─ moonbit/                       # MoonBit 模块（moon.mod / cmd / packages / justfile.nu / _devops）
   └─ vite-react-moonbit/            # 第 12 章的测试项目
```

运行时**零依赖**（用 `node:child_process` / `node:fs`），`vite` 为 `peerDependency`，`typescript` 仅在生成类型时按需（不强制）。

### 4.3 dev 数据流

```
浏览器 import "virtual:moonbit/packages/vite_moonc_lib"
        │
        ▼ resolveId → "\0moonc:api:packages/vite_moonc_lib"
        ▼ load
   ┌───────────────────────────────────────────────┐
   │ 若 lastBuild 尚未成功：await scheduler.ensure()│
   │ backend=js  → export * from "…artifact…"       │
   │ backend=wasm→ loader(TLA) + WASM_URL           │
   └───────────────┬───────────────────────────────┘
                   ▼
   wasm: GET /__moonc/wasm/<b64(pkg)>.wasm?v=<hash>  ← configureServer 中间件
   js  : /@fs/<abs>/_build/js/debug/.../x.js        ← Vite 文件管线（需 fs.allow）
```

### 4.4 build 数据流

```
buildStart(this.environment)
   → backend = resolveBackend(environment)        # client: wasm / ssr: js（auto）
   → scheduler.build({backend, profile:'release', packages})
   → artifacts 索引
load("\0moonc:api:…")
   js  : export * from "virtual:moonbit-artifact/<pkg>"（resolveId 映射到绝对路径，交给打包器 tree-shake）
   wasm: this.emitFile({type:'asset', name:'moonc-<pkg>-<hash>.wasm', source})
         → WASM_URL = import.meta.ROLLUP_FILE_URL_<refId>
generateBundle → 可选写 moonc-manifest.json（P1）
```

---

## 5. 插件形态与配置项

### 5.1 形态

- npm 包：`vite-plugin-moonc`（与仓库 MoonBit 侧 `itang/vite-moonc`、CLI `cmd/vite_moonc` 命名一致）
- 默认导出工厂：`moonc(options)` → `Plugin`
- `name: 'vite-plugin-moonc'`，`enforce: 'pre'`，`sharedDuringBuild: true`，`perEnvironmentStartEndDuringDev: true`
- 同时适用 `vite dev` / `vite build` / `vite preview`（preview 只读构建产物，无需特殊处理）

### 5.2 配置项（完整接口，实现即照此定义）

```ts
/** 产物后端。wasm 表示 wasm-gc；wasm-linear 为线性内存后端（P2） */
export type MooncBackend = 'js' | 'wasm' | 'wasm-linear'

export interface MooncPackageSpec {
  /** 相对 moon 模块根的包路径，如 "packages/vite_moonc_lib" */
  path: string
  /** 覆盖包级后端 */
  backend?: MooncBackend
}

export interface MooncOptions {
  /** moon 模块根（含 moon.mod）。默认从 Vite root 向上查找 */
  projectRoot?: string

  /** 必填：要参与构建的 MoonBit 包（显式声明，不做隐式全量扫描） */
  packages: (string | MooncPackageSpec)[]

  /** 全局默认后端，默认 'js'；'auto' = 客户端 wasm、SSR/Node 用 js */
  backend?: MooncBackend | 'auto'

  /** 编译 profile。默认 dev='debug'、build='release' */
  profile?: 'debug' | 'release' | { dev?: 'debug' | 'release'; build?: 'debug' | 'release' }

  /** moon 可执行文件，默认 'moon' */
  moonBin?: string
  /** 追加给 `moon build` 的参数，如 ["--deny-warn"] */
  extraArgs?: string[]
  /** 传给 moon 的 --target-dir（默认不传，复用仓库 _build 增量缓存） */
  targetDir?: string

  /** 类型声明生成，默认 true */
  types?: boolean | { outFile?: string }   // 默认 "<viteRoot>/moonbit-env.d.ts"

  /** dev 监听，默认 true */
  watch?: boolean | { debounce?: number }  // 默认 debounce=80ms

  /** SSR 环境策略，默认 'auto'（即 js） */
  ssr?: 'auto' | 'js' | 'wasm' | 'error'

  /** wasm-gc 加载参数 */
  wasm?: {
    /** 生成模块的加载方式：tla=顶层 await 直接导出；manual=导出 init() */
    loadMode?: 'tla' | 'manual'          // 默认 'tla'
    /** 是否启用 JS String Builtins（对应 moon.pkg 的 use-js-builtin-string） */
    builtins?: boolean                   // 默认 true
    /** imported string constants 的模块名，必须与 moon.pkg 一致 */
    importedStringConstants?: string     // 默认 "_"
  }

  /** 构建超时（ms），默认 120000 */
  timeout?: number
  /** 日志级别，默认 'info' */
  logLevel?: 'silent' | 'info' | 'debug'
}
```

### 5.3 默认值汇总

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `backend` | `'js'` | 默认选兼容性最好的 js；需要 wasm 时显式传 `'wasm-gc'` |
| `profile.dev` | `'debug'` | 增量快、诊断全 |
| `profile.build` | `'release'` | 体积与性能 |
| `watch.debounce` | `80` | 编辑器保存常连发多次事件 |
| `types` | `true` | 「像 TS 一样」的关键 |
| `ssr` | `'auto'` | SSR 走 js（Node 限制） |
| `wasm.loadMode` | `'tla'` | 业务代码 `import { hello } from 'virtual:...'` 直接可用 |
| `wasm.importedStringConstants` | `'_'` | 与 MoonBit 编译器默认值一致 |
| `timeout` | `120000` | 首次构建含依赖编译 |

### 5.4 校验规则（失败即抛，信息必须可操作）

| 规则 | 级别 | 报错文案模板 |
| --- | --- | --- |
| `packages` 为空 | error | `[vite-plugin-moonc] options.packages 不能为空，请填写如 "packages/vite_moonc_lib" 的包路径` |
| 找不到 `moon.mod` | error | `[vite-plugin-moonc] 未在 <dir> 及其祖先目录找到 moon.mod；如项目在子目录，请设置 projectRoot` |
| 包目录不存在 / 无 `moon.pkg` | error | `[vite-plugin-moonc] 包 "<pkg>" 不存在或缺少 moon.pkg（相对 <moonRoot>）` |
| 存在 `moon.pkg.json` 而非 `moon.pkg` | error | `[vite-plugin-moonc] 检测到旧格式 moon.pkg.json，请先执行 "moon -C <root> fmt" 迁移` |
| 包 `pkgtype` 为 `library` | error（wasm/js 后端） | `[vite-plugin-moonc] 包 "<pkg>" 是 library，无法产出独立产物；请改为 pkgtype(kind: "foreign_library")` |
| 包 `pkgtype` 为 `executable` 且用于浏览器 | error | `[vite-plugin-moonc] 包 "<pkg>" 是 executable，产物包含 main 与 node 内置模块，不能用于浏览器；请建一个 foreign_library 包装包` |
| wasm 后端 + `use-js-builtin-string` 未开启 | warn | `[vite-plugin-moonc] 包 "<pkg>" 未启用 use-js-builtin-string，字符串将以不透明 GC 对象跨边界；建议在 moon.pkg 中开启` |
| `backend='wasm-linear'` 但未配 `export-memory-name` | error | `[vite-plugin-moonc] wasm-linear 需要 moon.pkg 的 link.wasm.export-memory-name 导出内存` |
| 配置了 `ssr: 'wasm'` | error | `[vite-plugin-moonc] Node 无法实例化 js-string wasm（见设计文档 §2.3），SSR 请使用 js 后端` |
| `moon` 不在 PATH | error | `[vite-plugin-moonc] 找不到 moon 可执行文件，请安装 MoonBit 工具链或设置 options.moonBin` |

### 5.5 使用示例

```ts
// examples/vite-react-moonbit/vite.config.ts
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import moonc from 'vite-plugin-moonc'

export default defineConfig({
  plugins: [
    react(),
    moonc({
      projectRoot: '../moonbit',
      packages: ['packages/vite_moonc_lib'],
      backend: (process.env.MOONC_BACKEND as 'wasm' | 'js') ?? 'wasm',
      types: true,
    }),
  ],
  build: { target: 'esnext' }, // wasm 的 TLA 加载入口需要
})
```

---

## 6. 虚拟模块协议

### 6.1 id 规范

| 公共 id | 内部 id | 用途 |
| --- | --- | --- |
| `virtual:moonbit/<pkgPath>` | `\0moonc:api:<pkgPath>` | 调用入口（js re-export / wasm loader） |
| `virtual:moonbit/<pkgPath>?url` | `\0moonc:url:<pkgPath>` | 仅 wasm：返回 `.wasm` 的 URL 字符串（`export default url`） |
| `virtual:moonbit/<pkgPath>?raw` | `\0moonc:raw:<pkgPath>` | 调试：返回产物文本（js 源码 / wasm base64 可读摘要） |
| `virtual:moonbit/env` | `\0moonc:env` | 构建信息：`{ backend, profile, packages: [...], hashes: {...} }`（P1） |
| `virtual:moonbit-artifact/<pkgPath>` | 解析为磁盘绝对路径 | 内部使用，供 js 后端 re-export，交给打包器处理 |

`<pkgPath>` 必须与 `options.packages` 中的声明**逐字一致**（不做大小写/斜杠宽容），避免歧义；`resolveId` 未命中时抛错：
`[vite-plugin-moonc] 未知的 MoonBit 包 "<x>"，可选：<列表>`。

### 6.2 js 后端生成的模块

```js
// \0moonc:api:packages/vite_moonc_lib  (dev / build 相同)
export * from "virtual:moonbit-artifact/packages/vite_moonc_lib"
```

`virtual:moonbit-artifact/x` 由 `resolveId` 映射到 `_build/js/<profile>/build/<pkg>/<name>.js` 的**绝对路径**（正斜杠）。
dev 下需 `this.environment.addSafeModule(absPath)`（Vite 6+ 的 Environment API），否则当 `_build` 落在 `server.fs.allow` 之外会被 403。
build 下由打包器直接读取文件做 tree-shake / minify。

### 6.3 wasm 后端生成的模块（TLA 模式，默认）

```js
const __WASM_URL = "__MOONC_WASM_URL__";     // 由插件按环境替换，见 §6.5
const __IMPORTS = {};                        // console 等宿主依赖按需注入（P1）

let __instance
async function __init() {
  if (!__instance) {
    let resp = await fetch(__WASM_URL);
    try {
      ({ instance: __instance } = await WebAssembly.instantiateStreaming(
        resp,
        __IMPORTS,
        { builtins: ["js-string"], importedStringConstants: "_" },
      ));
    } catch (e) {
      // 服务器未以 application/wasm 返回或被 Content-Type 干扰时回退
      const bytes = await (await fetch(__WASM_URL)).arrayBuffer();
      const mod = await WebAssembly.instantiate(bytes, __IMPORTS, {
        builtins: ["js-string"], importedStringConstants: "_",
      });
      __instance = mod.instance;
    }
  }
  return __instance
}

const __exp = (await __init()).exports
export const hello = __exp.hello
export const createUser = __exp.createUser
export const get_name = __exp.get_name
export const get_age = __exp.get_age
```

要点：

- 导出名列表来自 artifact 对应的 `.mbti` + `#export_name`（§11.2），**不是**硬编码；
- `builtins` / `importedStringConstants` 来自 `options.wasm`，必须与 `moon.pkg` 的 `use-js-builtin-string` / `imported-string-constants` 一致；
- 结构体/枚举返回值在 JS 侧是**不透明 GC 引用**（实测 `createUser` 返回对象可回传给 `get_name/get_age`），文档中需明示，不能直接 `JSON.stringify`。

### 6.4 wasm 后端生成的模块（manual 模式，`wasm.loadMode: 'manual'`）

```js
let __p
export function init() {
  __p ??= (async () => {
    const { instance } = await WebAssembly.instantiateStreaming(
      fetch(__WASM_URL), __IMPORTS,
      { builtins: ["js-string"], importedStringConstants: "_" },
    )
    return instance.exports
  })()
  return __p
}
export function hello(...args) {
  throw new Error('[vite-plugin-moonc] 请先 await init() 再调用 hello')
}
```

适用场景：`build.target` 不支持 TLA（es2019 及以下），或用户希望自己控制初始化时机。

### 6.5 资源 URL 策略（dev 与 build 的唯一分叉点）

| 环境 | `__MOONC_WASM_URL__` 的替换值 | 机制 |
| --- | --- | --- |
| dev | `"/__moonc/wasm/<b64url(pkgPath)>.wasm?v=<hash>"` | `configureServer` 注册中间件，直接读 `_build` 产物返回；`Content-Type: application/wasm`、`ETag=<hash>`、`Cache-Control: no-cache`，命中 ETag 返回 304 |
| build | `import.meta.ROLLUP_FILE_URL_<refId>` | `load` 中 `this.emitFile({ type: 'asset', name: 'moonc-<name>-<hash>.wasm', source })` |

这样浏览器侧代码形态一致，仅 URL 表达式不同；`<hash>` 用产物内容的 sha256 前 8 位，保证变更后 URL 变化、不被缓存。

中间件同时提供（P1）：
- `GET /__moonc/status` → `{ ok, backend, profile, lastBuildAt, errors }`，供测试脚本与调试页使用。

---

## 7. dev 链路

### 7.1 时序

```
vite dev
  ├─ config()            : 追加 server.fs.allow(moonRoot)（含 _build 祖先）；不改 optimizeDeps
  ├─ configResolved()    : 记录 root/command/mode；初始化 workspace
  ├─ configureServer()   : 注册 /__moonc/* 中间件；注册 watcher；首次构建（不阻塞 server 启动）
  ├─ buildStart(env)     : 若首次构建未完成则 await（保证首个请求拿到产物）
  ├─ resolveId/load      : 按 §6 生成模块
  ├─ (watch 事件)         : debounce → scheduler.rebuild() → 全量失效 + full-reload
  └─ closeServer()       : flush 未完成构建、移除 watcher、释放子进程
```

### 7.2 构建调度器

需求：moon 自身对同一 `_build` 有文件锁（实测并发会打印 `Blocking waiting for file lock`），所以**同一 moonRoot 的构建必须串行**。

```
状态:
  queue: Promise<void>          // 串行链
  generation: number            // 递增；构建完成时比对，丢弃过期结果
  lastResult: BuildResult|null
  lastError: Diagnostic[]|null
  pending: number               // 合并窗口内的请求数

ensureBuilt(reason):
  if (lastResult && !dirty) return lastResult
  return enqueue(() => doBuild())

schedule(reason):               // 文件变更路径
  dirty = true
  clearTimeout(timer); timer = setTimeout(() => enqueue(doBuild), debounce)

doBuild():
  gen = ++generation
  res = await moonCli.build({ backend, profile, packages })
  if (gen !== generation) return      // 已被更新请求取代
  if (res.ok) { lastResult = res; lastError = null; hashes = sha256(artifacts) }
  else        { lastError = res.diagnostics }   // 保留旧产物，页面不白屏
  emitChange(res)
```

### 7.3 监听范围

| 监听 | 忽略 |
| --- | --- |
| `<moonRoot>/**/*.mbt`（排除 `_build`、`.mooncakes`） | `_build/**`（防自触发循环） |
| `<moonRoot>/moon.mod` | `node_modules/**` |
| 每个包目录下的 `moon.pkg` | `dist/**`、`.vite-moonc/**` |
| （P1）`.mooncakes/**/moon.pkg`：依赖变化提示重启 | `.git/**` |

`watch: false` 时只做首次构建，不注册 watcher（适合 CI 或纯 build）。

### 7.4 变更后的失效与刷新

1. 增量构建成功且产物 hash 变化：
   - 对每个 environment 的 `moduleGraph`，失效所有 `\0moonc:*` 模块：
     `this.environment.moduleGraph.invalidateModule(mod, invalidated, Date.now(), true)`
   - `server.environments.client.hot.send({ type: 'full-reload' })`（SSR 环境不刷新页面）
2. 构建失败：
   - `environment.hot.send({ type: 'error', err: { message, stack, plugin: 'vite-plugin-moonc' } })`（失败时 Vite 会显示错误遮罩）
   - 同时 `config.logger.error` 打印格式化诊断（相对路径 + `file:line:col error[code]: message`）
3. `hotUpdate(ctx)`：仅做「吞掉」处理——当 `ctx.file` 命中 MoonBit 源文件时返回 `[]`，避免 Vite 把它当作普通模块处理；真正的重建逻辑在 watcher 中（`hotUpdate` 的 `modules` 只包含模块图里的文件，`.mbt` 不在其中，不能作为触发点）。

### 7.5 为什么不做模块级 HMR

MoonBit 一次 `moon build` 产出一个整体 `.js`/`.wasm`（链接期决定符号与内存布局），没有「单函数热替换」语义。强行局部替换会破坏闭包与全局状态，收益低风险高。整页刷新延迟实测在百毫秒级（增量构建），用户感知可接受。若未来 `moon` 提供增量链接/模块热替换 API，只需替换 §7.4 第 1 步。

### 7.6 dev 安全与路径

- `server.fs.allow` 追加 `moonRoot`（以及 `targetDir`，若自定义）；
- Windows 路径统一 `normalizePath`（`\` → `/`），虚拟模块里出现的路径一律正斜杠；
- `/__moonc/wasm/*` 中间件只允许访问 `_build` 下的已登记 artifact，路径通过 `Map<pkgPath, absPath>` 查找，**不接受**用户传入任意路径（避免目录穿越）。

---

## 8. build 链路

### 8.1 时序

```
vite build
  ├─ configResolved(): command='build'；profile='release'
  ├─ buildStart(env) : backend = resolveBackend(env.name)   // client→wasm，ssr→js（auto）
  │                    await scheduler.ensure({backend, profile:'release', packages})
  ├─ resolveId/load  : 按 env 的 backend 生成模块
  ├─ emitFile        : wasm → 资产；js → 交给打包器
  ├─ generateBundle  : 打印产物表；P1 写 moonc-manifest.json
  └─ closeBundle     : 无
```

### 8.2 多环境与去重

- Vite 6+ 同一进程内可能同时构建 `client` 与 `ssr`：
  - 后端解析：`backend: 'auto'` → `environment.name === 'ssr' ? 'js' : 'wasm'`；
  - 两个 environment 若解析到同一 `(backend, profile, packages)`，共享同一个构建 Promise；
  - 不同后端（client=wasm、ssr=js）会触发两次 `moon build`（`--target` 不同），这是预期开销，且会命中各自增量缓存。
- `buildStart` 在 dev 下默认只对 client 调用，因此插件显式开启 `perEnvironmentStartEndDuringDev: true`，保证 SSR dev 也能拿到产物。
- 插件标记 `sharedDuringBuild: true`，使 dev/build 共用同一份状态（产物索引、hash）。

### 8.3 产物命名

| 产物 | 命名 | 说明 |
| --- | --- | --- |
| wasm 资产 | `assets/moonc-<pkgName>-<contentHash8>.wasm` | 通过 `emitFile({name})`，最终文件名由打包器加 hash；<contentHash8> 用于插件内部缓存与 manifest |
| js 产物 | 不单独 emit | 由打包器把 `virtual:moonbit-artifact/<pkg>` 的绝对路径模块打进 chunk，参与 tree-shake 与 minify |
| sourcemap | P2：映射 `.wasm.map` 到 `assets/` | 便于 DevTools 单步调试 MoonBit |

### 8.4 加载路径在 build 下的验证点

`import.meta.ROLLUP_FILE_URL_<ref>` 是 Rollup/Rolldown 的标准占位符，Vite build 支持。若实现时发现 Rolldown 对 `?url`/占位符行为有差异，**回退方案**：`load` 返回 `import wasmUrl from "<absPath>?url"; export ...`，依赖 Vite 内置的 `?url` 资源管线（dev 下绝对路径需 `addSafeModule`）。两种方案在插件里用同一函数 `resolveWasmUrlExpr(env)` 封装，切换成本低。

### 8.5 `build.target`

wasm 的 TLA 入口要求目标环境支持顶层 await：

- 默认建议示例项目设置 `build: { target: 'esnext' }`；
- 若用户未设置且构建报 `Top-level await is not available in the configured target environment`，插件在 `config` 阶段检测 `build.target` 低于 `es2022` 时给出警告，并提示两个选项：提高 target 或 `wasm.loadMode: 'manual'`。

---

## 9. wasm / js 目标的切换

### 9.1 切换矩阵

| `backend` | moon 命令 | 对 `moon.pkg` 的要求 | 产物 | 运行时要求 | 适用 |
| --- | --- | --- | --- | --- | --- |
| `'js'` | `--target js` | `pkgtype(kind:"foreign_library")`，函数加 `#export_name` | `.js`（ESM） | 任意 ES2020+ 环境（浏览器 / Node / Bun / Deno） | SSR、Node 脚本、兼容性优先 |
| `'wasm'`（映射 wasm-gc） | `--target wasm-gc` | 同上 + `link: {"wasm-gc": {"use-js-builtin-string": true}}` | `.wasm` | 浏览器（Chrome 131+ / 现代 Edge、Safari、Firefox 近期版本） | 浏览器端可选，体积小、字符串零拷贝 |
| `'wasm-linear'`（P2） | `--target wasm` | 同上 + `link: {"wasm": {"export-memory-name": "memory"}}` | `.wasm` + 生成编组 glue | 任意支持 wasm MVP 的环境 | 需要共享线性内存 / 非浏览器宿主 |

### 9.2 选择逻辑

```
resolveBackend(envName, pkgSpec):
  if pkgSpec.backend: return pkgSpec.backend
  if options.backend === 'auto': return envName === 'ssr' ? 'js' : 'wasm'
  if envName === 'ssr':
      if options.ssr === 'error' && options.backend === 'wasm': throw ...
      return options.ssr === 'wasm' ? 'wasm' : 'js'   // ssr: 'auto' → js
  return options.backend
```

### 9.3 诊断（切换失败的可操作提示）

| 场景 | 提示 |
| --- | --- |
| 选了 wasm 但包是 library | 见 §5.4，附 `moon.pkg` 修改片段 |
| 未开 `use-js-builtin-string` | 警告 + 浏览器里字符串会变成不透明对象；给出 `moon.pkg` 片段 |
| 产物导出为空 | `moon build` 成功但 `.mbti` 无可导出符号：提示「请给要暴露的函数加 `#export_name("name")`」 |
| `#export_name` 重名 | 编译期由 moon 报错，插件透传诊断 |
| SSR 使用 wasm | 直接拒绝（§5.4），并说明 Node 实测不支持 js-string builtins |

### 9.4 wasm-linear 的编组设计（P2，仅列方案不实现）

- `moonbit_string_t`：`[length: i32][utf16 code units...]` 的指针；
- 需要 JS 侧工具：`writeString(mem, str) -> ptr`、`readString(mem, ptr) -> string`、`free(ptr)`；
- 结构体按 `#export_name` 的 C ABI 布局逐字段读写；
- 该层必须由插件生成并随包提供（`virtual:moonbit/<pkg>` 内部使用），不暴露给用户。
- 风险：ABI 私有、跨版本可能变化；因此默认不启用，且文档标注 experimental。

---

## 10. 与现有 moon 工具链的衔接

### 10.1 `moon.mod`

- 插件把 `moon.mod` 所在目录作为**唯一工作目录**（`cwd`），所有 `moon build` 从这里执行；
- 读取 `name = "itang/vite-moonc"` 用于拼 artifact 的 `package` 字段（artifact JSON 里是 `itang/vite-moonc/packages/vite_moonc_lib`）：
  `package = <moduleName> + "/" + <pkgPath>`；
- 若 `moon.mod` 含 `preferred_target`，插件不依赖它（显式传 `--target`），避免隐式行为。

### 10.2 `packages/` 与 `cmd/`（均在 `examples/moonbit` 下）

- `examples/moonbit/packages/vite_moonc_lib`：测试项目直接复用的 MoonBit 库（foreign_library，已具备 `#export_name` 与 `use-js-builtin-string`）；
- `examples/moonbit/cmd/vite_moonc`：**不参与** Vite 构建。它是 MoonBit 侧 CLI，未来可作为「构建驱动」的替代实现（见 §10.6），但插件第一阶段直接调用 `moon`，减少一层不可控依赖。

### 10.3 路径与元数据解析算法（实现照此写）

```
findMoonRoot(start):
  逐级向上查找 moon.mod，找到返回目录；到盘符根仍未找到 → 抛 MOON_MOD_NOT_FOUND

loadPackageMeta(pkgPath):
  dir = join(moonRoot, pkgPath)
  必须存在 dir/moon.pkg（否则若存在 moon.pkg.json → 提示 moon fmt 迁移）
  kind      = 正则 /pkgtype\s*\(\s*kind\s*:\s*"([^"]+)"/      默认 "library"
  useJsStr  = /"use-js-builtin-string"\s*:\s*true/           默认 false
  expMem    = /"export-memory-name"\s*:\s*"([^"]+)"/
  artifactName = basename(dir)                                 // 产物文件名
  moonPkgId = moduleName + "/" + pkgPath.replace(/\\/g,'/')
```

### 10.4 `_build` 与缓存

- 默认不传 `--target-dir`：复用仓库 `_build` 与 `.moon_db` 增量缓存（与 `justfile.nu` 的 `main run/build` 共享，切 Vite 与切 CLI 不重复编译）；
- `options.targetDir` 可把产物隔离到 `node_modules/.vite-moonc/_build`，适合「不想让 Vite 污染 `_build`」的团队；
- `_build` 已在 `.gitignore` 中，无需新增忽略项。

### 10.5 `justfile.nu` 增量（设计，不落地）

在 `examples/moonbit/justfile.nu` 追加（保持现有 `main run` / `main run:js` 等不变，避免破坏 MoonBit CLI 工作流）。注意 justfile 位于 `examples/moonbit`，而 npm 工作区根在仓库根，因此统一用 `--prefix ../..`：

```nu
# Web 侧（Vite + MoonBit），npm 工作区根在 ../..
def 'main web:install' [] {
    do-with 'web install' { npm --prefix ../.. install }
}

def --wrapped 'main web:dev' [...args] {
    do-with 'web dev' {
        npm --prefix ../.. run dev -w vite-react-moonbit -- ...$args
    }
}

def 'main web:build' [--backend: string = "wasm"] {
    do-with $"web build ($backend)" {
        npm --prefix ../.. run $"build:($backend)" -w vite-react-moonbit
    }
}

def 'main web:verify' [] {
    do-with 'web verify' {
        npm --prefix ../.. run verify -w vite-react-moonbit
    }
}

def 'main web:typecheck' [] {
    do-with 'web typecheck' {
        npm --prefix ../.. run typecheck -w vite-react-moonbit
    }
}
```

根 `package.json` **就是插件包本身**，同时暴露示例脚本（`workspaces` 只保留 examples）：

```json
{
  "name": "vite-plugin-moonc",
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "files": ["dist"],
  "workspaces": ["examples/*"],
  "peerDependencies": { "vite": ">=6.0.0" },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "dev": "npm run dev -w vite-react-moonbit",
    "build:wasm": "npm run build:wasm -w vite-react-moonbit",
    "build:js": "npm run build:js -w vite-react-moonbit",
    "typecheck:example": "npm run typecheck -w vite-react-moonbit",
    "verify": "npm run verify -w vite-react-moonbit"
  }
}
```

示例项目通过 `"vite-plugin-moonc": "file:../.."` 依赖根包（workspace 根自身不是 workspace 成员，不能用 `"*"`；`npm install` 后会在示例的 `node_modules` 下生成指向仓库根的 junction）。

### 10.6 与 `examples/moonbit/cmd/vite_moonc` 的关系（前置设计）

`examples/moonbit/cmd/vite_moonc` 是 MoonBit 写的 CLI（含 argparse/fs 示例代码）。两种终态：

1. **短期（本设计）**：Node 插件直接 spawn `moon`，`cmd/` 不动；
2. **中期（可选）**：把「找包 / 构建 / 解析 artifact」逻辑下沉到 MoonBit CLI，插件调用 `vite_moonc build --json`；
   为平滑迁移，Node 侧 `MoonCLI` 接口与 MoonBit CLI 的 JSON 输出字段**保持同名**：
   `{ ok, artifacts: [{ package, target_backend, path }], diagnostics: [{ level, error_code, path, loc, message }] }`。
   这样替换实现时插件上层（scheduler / virtual）零改动。

---

## 11. TypeScript 类型生成

### 11.1 触发与输出

- 触发：每次构建成功后（dev 首次成功、build 结束时）生成；
- 输出：默认 `<viteRoot>/moonbit-env.d.ts`（`options.types.outFile` 可改）；
- 文件头写 `// Generated by vite-plugin-moonc. DO NOT EDIT.`，并在文件变化时记录日志；
- 使用方式：`tsconfig.json` 的 `include` 加上该文件（示例项目已内置）；插件检测不到包含时给 warn。

### 11.2 导出名映射算法

1. `moon build` 成功后读取包内 `pkg.generated.mbti`（`moon info` 的产物，仓库已有）拿到 **类型**；
2. 扫描该包 `*.mbt`，用正则 `#export_name\("([^"]+)"\)\s*(?:pub\s+)?fn\s+(\w+)` 建立 `MoonBit 名 → JS 名` 映射；
3. **兜底校验**：读取产物 `.js`（js 后端）里的 `export { … as … }` 列表；若两者不一致，以产物为准并 warn；
4. 没有 `#export_name` 的函数不导出（与 moon 行为一致），不生成声明。

### 11.3 输出示例

```ts
// Generated by vite-plugin-moonc. DO NOT EDIT.
declare module "virtual:moonbit/packages/vite_moonc_lib" {
  declare const __opaque: unique symbol

  export interface User { readonly [__opaque]: never }

  export function hello(name: string): string
  export function createUser(name: string, age: number): User
  export function get_name(user: User): string
  export function get_age(user: User): number
}

declare module "virtual:moonbit/*?url" {
  const url: string
  export default url
}
```

### 11.4 mbti → TS 映射表

| MoonBit（mbti） | TS | 备注 |
| --- | --- | --- |
| `Int` / `Int32` / `UInt` | `number` | |
| `Int64` / `UInt64` | `bigint` | wasm-gc 下 i64 映射为 bigint |
| `Double` / `Float` | `number` | |
| `Bool` | `boolean` | |
| `String` | `string` | wasm 需开启 js-string |
| `Char` | `string` | 单字符字符串 |
| `Unit` | `void` | |
| `Array[T]` / `FixedArray[T]` | `T[]` | |
| `Bytes` | `Uint8Array` | |
| `Map[K,V]` / `HashMap[K,V]` | `Map<K,V>` | 仅当可跨边界时 |
| `Option[T]` | `T \| undefined` | |
| `Result[T,E]` | `{ ok: T } \| { err: E }` | 约定式映射，文档注明 |
| `struct` / `enum` | 不透明 branded 类型 | JS 不能构造，只能回传 |
| 泛型函数 | 不生成 | `#export_name` 本身禁止泛型 |

- 解析失败（未知类型）→ 该函数声明为 `(...args: unknown[]) => unknown` 并 warn，不阻塞构建。

---

## 12. 测试项目规划：`examples/vite-react-moonbit`

### 12.1 定位

- 一个真实的 Vite + TypeScript + React 应用，页面直接调用 MoonBit 导出的 `hello` / `createUser` / `get_name` / `get_age`；
- 同一份代码可分别用 `wasm` 与 `js` 两种后端构建，用于验证切换；
- 既用于人工体验（`npm run dev`），也用于自动化验收（`npm run verify`）。

### 12.2 目录结构

```
examples/
├─ moonbit/                  # MoonBit 模块根（moon.mod / cmd / packages / justfile.nu）
└─ vite-react-moonbit/
   ├─ package.json           # react 19 / vite 8 / @vitejs/plugin-react 6 / typescript 5.9 / vite-plugin-moonc(file:../..)
   ├─ index.html             # <div id="root">
   ├─ vite.config.ts         # plugins: [react(), moonc({ projectRoot: '../moonbit', packages: ['packages/vite_moonc_lib'] })]
   ├─ tsconfig.json          # include: ["src", "moonbit-env.d.ts"]
   ├─ tsconfig.node.json
   ├─ moonbit-env.d.ts         # 由插件生成（git 忽略）
   ├─ src/
   │  ├─ main.tsx            # createRoot(...).render(<App/>)
   │  ├─ moonbit.ts          # 唯一的 MoonBit 出口，集中 import + 再导出
   │  ├─ App.tsx             # 展示 MoonBit 字符串 + 一个交互（age + 1）
   │  ├─ App.css
   │  └─ vite-env.d.ts       # /// <reference types="vite/client" />
   └─ verify.mjs             # 自动化验收脚本（见 §12.5）
```

> MoonBit 侧**不新增包**，直接复用 `examples/moonbit/packages/vite_moonc_lib`：它已经是 `foreign_library`、已有 `#export_name`、已开启 `use-js-builtin-string`，可同时满足 js 与 wasm 两种后端。这样测试项目验证的是「插件 + 现有工具链」的衔接，而不是新造业务代码。若产品希望演示更多交互，实现阶段可在 `examples/moonbit/packages/vite_moonc_lib/hello.mbt` 追加一个 `add(a:Int,b:Int)->Int`（用 `#export_name("add")`），属于可选增量。

### 12.3 关键文件要点

`src/moonbit.ts`（**类型收口点**，页面只从这里取 MoonBit 能力）：

```ts
import { hello, createUser, get_name, get_age } from 'virtual:moonbit/packages/vite_moonc_lib'

export const moonbit = { hello, createUser, get_name, get_age }
```

`src/App.tsx`（页面同时消费 TS 逻辑与 MoonBit 逻辑）：

```tsx
import { useState } from 'react'
import { moonbit } from './moonbit'

export default function App() {
  const [age, setAge] = useState(20)
  const user = moonbit.createUser('itang', age)
  return (
    <main>
      <h1>{moonbit.hello(moonbit.get_name(user))}</h1>
      <p id="moonbit-output">age = {moonbit.get_age(user)}</p>
      <button onClick={() => setAge((a) => a + 1)}>age + 1</button>
    </main>
  )
}
```

`vite.config.ts`：见 §5.5；`MOONC_BACKEND` 环境变量用于切换后端，便于同一个项目验证两条路径。

### 12.4 人工验证步骤

| 步骤 | 命令 | 期望 |
| --- | --- | --- |
| 安装 | 仓库根 `npm install` + `npm run build` | 示例的 `node_modules/vite-plugin-moonc` 是指向仓库根的 junction；根 `dist/` 已产出 |
| dev + wasm | `npm run dev` | 页面显示 `Hello, 世界 itang from vite-moonc!`；DevTools Network 中 `.wasm` 200 且 `application/wasm` |
| dev 热更 | 修改 `examples/moonbit/packages/vite_moonc_lib/hello.mbt` 文案并保存 | 1 秒内页面整页刷新并显示新文案；终端出现重编译日志 |
| build + wasm | `npm run build:wasm` | `dist/assets/*.wasm` 存在；`npm run preview -w vite-react-moonbit` 正常显示 |
| build + js | `npm run build:js`（nu：`main web:build --backend js`） | `dist` 中无 `.wasm`；功能一致 |
| 类型 | `npm run typecheck:example` | `tsc --noEmit` 通过，`virtual:moonbit/*` 无 implicit any |
| 错误体验 | 在 `hello.mbt` 里删一个花括号保存 | 浏览器错误遮罩显示 `hello.mbt:line:col error[xxxx]: ...`；修复后自动恢复 |

### 12.5 自动化验收脚本设计（`verify.mjs`）

> 已由 `test/` 下的 Vitest 套件取代（`npm run test`），本节保留为历史设计记录。当前实现见根目录 `vitest.config.ts`、`test/unit`、`test/integration` 与 `.github/workflows/ci.yml`。

纯 Node 实现（`node:child_process` + `node:fs`），不引入测试框架，避免额外依赖：

```
1. 清理 dist 与 node_modules/.vite-moonc
2. 以 MOONC_BACKEND=js 运行 vite build
   断言 A1: dist/assets/*.js 中存在字符串 "from vite-moonc!"（MoonBit 产物被打进 bundle）
   断言 A2: dist/**/*.wasm 不存在
   断言 A3: moonbit-env.d.ts 已生成且包含 "declare module \"virtual:moonbit/packages/vite_moonc_lib\""
3. 以 MOONC_BACKEND=wasm 运行 vite build
   断言 B1: dist/assets/*.wasm 恰好 1 个，字节数 > 1024
   断言 B2: dist 内某个 .js 引用了该 wasm 的文件名
   断言 B3: 该 wasm 可被 WebAssembly.Module 编译（Node 可 parse，但不可 instantiate —— 只做 parse 断言）
4. 用 vite preview 起服务（随机端口），用 Playwright chromium 打开页面
   断言 C1: h1 文本等于 "Hello, 世界 itang from vite-moonc!"
   断言 C2: 点击 "age + 1" 后 #moonbit-output 文本变为 "age = 21"
5. 以 MOONC_BACKEND=wasm 启动 vite dev（随机端口）
   断言 D1: GET / 返回 200 且含 <div id="root">
   断言 D2: GET /virtual:moonbit/packages/vite_moonc_lib 返回 200 且含 "instantiateStreaming"
   断言 D3: GET /__moonc/wasm/<b64>.wasm 返回 200 且 Content-Type=application/wasm
6. 汇总打印 PASS/FAIL 表，任一失败以非 0 退出
```

依赖与门槛：

- Playwright 的 chromium 需 ≥131（支持 JS String Builtins）；若 CI 无法装浏览器，则把步骤 4 降级为「构建产物静态断言 + 手动验证」，并在报告中标注 `BLOCKED(browser)`，**不能**用 Node 假装通过（Node 实测无法实例化，见 §2.3）；
- 替代方案：用 Deno（`deno run --v8-flags=--experimental-wasm-imported-strings`）作为 wasm 运行时的备选验证器。

### 12.6 测试项目为什么能覆盖需求

| 需求 | 覆盖方式 |
| --- | --- |
| `vite dev` 支持 ts + moonbit | 12.4「dev + wasm」「dev 热更」 |
| `vite build` 支持 ts + moonbit | 12.5 A1/B1（TSX 与 MoonBit 产物在同一 bundle） |
| build 产出 wasm 或 js | 12.5 步骤 2（js）与步骤 3（wasm）双跑 |
| 类型像 TS 一样 | A3 + `typecheck` |
| 与现有工具链衔接 | 直接用 `packages/vite_moonc_lib` 与 `_build`，不复制代码 |

---

## 13. 分阶段交付

| 阶段 | 内容 | 完成定义 |
| --- | --- | --- |
| **P0（必须）** | 插件骨架、配置校验、`moon build --output-json` 解析、`backend: js \| wasm`、虚拟模块、dev 全页刷新、build emitFile、测试项目 + verify 步骤 1–3 | `vite dev` 与 `vite build` 在两种后端下都跑通，产物正确 |
| **P1（应做）** | 类型生成（mbti→d.ts）、错误遮罩诊断格式化、`/__moonc/status`、`moonc-manifest.json`、`justfile.nu` 的 `web:*`、Playwright 端到端断言 | `typecheck` 通过、错误体验可演示、自动化全绿 |
| **P2（可选）** | `wasm-linear` 编组层、wasm sourcemap、`optimizeDeps` 预热、`autoDiscover` 包扫描、`moon bundle`/MoonBit CLI 驱动 | 文档标注 experimental，默认关闭 |

---

## 14. 交接说明（给实现工程师）

### 14.1 任务清单（建议提交粒度）

| # | 文件 / 产物 | 要点 |
| --- | --- | --- |
| 1 | 根 `package.json`（**即插件包**） | `type: module`、`exports` 指向 `dist/index.js`、`peerDependencies.vite: ">=6"`、`files: ["dist"]`、`workspaces: ["examples/*"]` |
| 2 | 根 `tsconfig.json` / `tsconfig.build.json` | 类型检查与 `dist` 输出（`rootDir: "src"`、`outDir: "dist"`） |
| 3 | `src/options.ts` | 严格按 §5.2 定义类型；`normalizeOptions` 完成默认值与路径绝对化 |
| 4 | `src/workspace.ts` | `findMoonRoot` / `loadPackageMeta` / `moduleName`，带进程内缓存（key=moonRoot+pkgPath+mtime） |
| 5 | `src/moon-cli.ts` | spawn、JSON 逐行解析、诊断格式化、超时与 kill、`env` 注入（`NO_COLOR=1`、`RUST_LOG=error`） |
| 6 | `src/scheduler.ts` | 串行链、debounce、generation、错误保留、按 `(moonRoot, backend, profile)` 去重 |
| 7 | `src/virtual.ts` | id 协议、js/wasm 代码模板、`resolveWasmUrlExpr(env)`、`emitFile` 封装 |
| 8 | `src/index.ts` | 钩子装配：`config` / `configResolved` / `configureServer` / `buildStart` / `resolveId` / `load` / `hotUpdate` / `generateBundle` / `closeServer` |
| 9 | `src/dts.ts`（P1） | mbti 解析 + `#export_name` 提取 + TS 映射表 |
| 10 | `examples/vite-react-moonbit/*` | 按 §12.2；`vite.config.ts` 用 `projectRoot: '../moonbit'`，依赖 `"vite-plugin-moonc": "file:../.."` |
| 11 | `examples/vite-react-moonbit/verify.mjs` | 按 §12.5 |
| 12 | `examples/moonbit/justfile.nu` 增量 | 按 §10.5；只新增 `web:*`，不动现有 `main run*` / `main test` |
| 13 | `.gitignore` 增量 | 已含 `node_modules/`、`dist/`、`dist-js/`、`dist-wasm/`、`moonbit-env.d.ts`、`.vite-moonc/`、`_build`、`.mooncakes/` |

### 14.2 关键 hook 装配（骨架，照此实现）

```ts
export default function moonc(rawOptions: MooncOptions): Plugin {
  const options = normalizeOptions(rawOptions)          // 同步校验，尽早报错
  let config: ResolvedConfig
  let ws: MoonWorkspace
  let scheduler: BuildScheduler

  return {
    name: 'vite-plugin-moonc',
    enforce: 'pre',
    sharedDuringBuild: true,
    perEnvironmentStartEndDuringDev: true,

    config(userConfig) {
      // wasm + 低 target 时给出提示；fs.allow 在 configureServer 里补（需要最终 root）
    },

    configResolved(resolved) {
      config = resolved
      ws = new MoonWorkspace({ root: resolved.root, projectRoot: options.projectRoot })
      scheduler = new BuildScheduler({ ws, cli, options })
    },

    configureServer(server) {
      server.middlewares.use('/__moonc', createMooncMiddleware(server, scheduler))
      if (options.watch !== false) attachWatcher(server, ws, scheduler)
      return () => { /* post-middleware（无） */ }
    },

    async buildStart() {
      const backend = resolveBackend(this.environment, options)
      await scheduler.ensure({ backend, profile: profileFor(config.command), packages: options.packages })
    },

    resolveId(id) { return resolveMooncId(id, ws, options) },
    load(id)      { return loadMooncModule(id, this, ws, scheduler, options) },

    hotUpdate(ctx) {
      if (ws.isMoonSource(ctx.file)) return []   // 吞掉，交给 watcher
    },

    generateBundle() { /* P1: 写 manifest、打印产物表 */ },
    closeServer() { scheduler.dispose() },
  }
}
```

### 14.3 实现坑位清单（按重要性）

1. **不要拼 `_build` 路径**：只信 `--output-json` 的 `artifact.path`（D1）。路径里的反斜杠要 `normalizePath`。
2. **stdout/stderr 分离**：JSON 在 stdout，日志在 stderr；必须逐行 `JSON.parse` 并 try/catch，非 JSON 行进 debug 日志（实测 `Finished.` 在 stderr，但不要依赖）。
3. **构建串行**：moon 对 `_build` 有文件锁，并发会阻塞；同 moonRoot 用一个 Promise 链。
4. **dev 错误不能抛给 server**：`buildStart` 首次失败可以让启动报错；但 watch 期间的失败必须走 `hot.send({type:'error'})` 并保留旧产物，否则页面直接 500。
5. **Node 不能跑 js-string wasm**：任何“服务端预览/SSR 用 wasm”的想法都行不通（实测）。`ssr` 默认 js。
6. **`buildStart` 在 dev 只跑 client**：需要 SSR dev 也要产物时，必须 `perEnvironmentStartEndDuringDev: true`。
7. **`addSafeModule`**：dev 下 `_build` 可能在 `fs.allow` 之外；在 `load`/`transform` 的同一 environment 内注册。
8. **虚拟 id 用 `\0` 前缀**：对外 `virtual:`，对内 `\0moonc:`；生成的源码里**不能**出现 `\0`（用 `virtual:moonbit-artifact/...` 这种可再解析的 specifier）。
9. **Windows**：`spawn('moon', ...)` 无需 `shell: true`（moon 是 exe）；`windowsHide: true`；路径统一 `/`。
10. **编码**：`stdout` 用 `setEncoding('utf8')`；中文文案（`Hello, 世界`）在 JS/WASM 断言里直接匹配，注意文件本身 UTF-8 无 BOM。
11. **hash 计算时机**：构建成功后对产物做 sha256（wasm/js 各一份）；dev URL 带 hash，build 资产名带 hash；hash 不变则不发 full-reload。
12. **`moon version` 兼容**：`moon 0.1.20261126` 起 `--output-json` 才有 artifact 消息；更低版本要给出明确提示而不是解析失败。
13. **`wasm.loadMode: 'tla'` 与 `build.target`**：目标低于 es2022 时 esbuild/oxc 会直接报错，需在 `config` 阶段预警。
14. **不要改用户的 `moon.pkg`**：只读+校验+给片段，避免“插件偷偷改源码”的信任问题。
15. **`options.packages` 顺序稳定**：拼命令与 hash 时排序，保证构建可复现。

### 14.4 调试命令

```powershell
# 只验证 moon 侧产物契约（在 MoonBit 模块根执行）
cd examples/moonbit
moon build --target wasm-gc --release --output-json packages/vite_moonc_lib

# 直接验证 wasm-gc 产物导出（Node 只能 parse，不能 instantiate）
node -e "const fs=require('fs');const m=new WebAssembly.Module(fs.readFileSync(process.argv[1]));console.log(WebAssembly.Module.exports(m))" _build/wasm-gc/release/build/packages/vite_moonc_lib/vite_moonc_lib.wasm

# 验证 js 产物是纯 ESM
Select-String -Path _build/js/release/build/packages/vite_moonc_lib/vite_moonc_lib.js -Pattern '^(import|export)'

# 回到仓库根，带插件调试日志启动示例
cd ../..
$env:DEBUG='vite-plugin-moonc*'; npm run dev
```

---

## 15. 验收标准

### 15.1 功能验收（架构验收人逐条勾选）

| ID | 验收项 | 命令 / 操作 | 通过标准 |
| --- | --- | --- | --- |
| AC-1 | ts + moonbit 共存构建 | `npm run build:wasm` | 构建成功；`dist/assets` 同时包含含 TSX 代码的 chunk 与 MoonBit 产物（js 内联或 wasm 资产） |
| AC-2 | dev 可用（wasm） | `npm run dev` | 页面显示 `Hello, 世界 itang from vite-moonc!`；`.wasm` 请求 200 且 `application/wasm` |
| AC-3 | dev 热更 | 修改 `examples/moonbit/packages/vite_moonc_lib/hello.mbt` 文案 | ≤2s 内页面整页刷新并出现新文案；终端有重编译日志 |
| AC-4 | build 产出 js | `npm run build:js`（或 nu `main web:build --backend js`） | `dist` 中无 `.wasm`；bundle 内含 `from vite-moonc!`；页面功能一致 |
| AC-5 | build 产出 wasm | `npm run build:wasm` | `dist/assets/*.wasm` 存在且被 JS 引用；`vite preview` 页面正常 |
| AC-6 | 产物切换零改源码 | 分别执行 `npm run build:js` 与 `npm run build:wasm` | 两次都成功，`moon.pkg` / `.mbt` 未被修改 |
| AC-7 | 类型完备 | `npm run typecheck:example` | `tsc --noEmit` 0 错误；`moonbit-env.d.ts` 含 `declare module "virtual:moonbit/packages/vite_moonc_lib"` 且函数签名与 `.mbti` 一致 |
| AC-8 | 编译错误体验 | 在 `.mbt` 制造语法错误 | 浏览器错误遮罩出现，含 `文件:行:列 error[code]`；修复后自动恢复，无需重启 dev server |
| AC-9 | 配置错误可诊断 | 把 `packages` 指向 library 包 | 构建立即失败，报错文案命中 §5.4（含 `pkgtype(kind: "foreign_library")` 修改建议） |
| AC-10 | 不污染仓库 | 完整跑一遍 dev + build | `git status` 仅出现预期新文件（`node_modules`、`dist`、`moonbit-env.d.ts` 均被忽略） |
| AC-11 | 自动化验收 | `npm run verify` | 脚本全绿（无浏览器环境时，浏览器相关项标注 BLOCKED 而非通过） |
| AC-12 | 构建幂等 | 连续两次 build | 第二次显著更快（命中 `_build` 增量）；产物 hash 不变 |

### 15.2 设计约束验收（不通过则打回实现）

| ID | 约束 | 检查方式 |
| --- | --- | --- |
| DC-1 | 不出现硬编码 `_build` 路径拼接 | code review：`grep -r "_build" src/` 仅允许出现在注释与 `targetDir` 文档中 |
| DC-2 | 不 patch 用户 `moon.pkg` / `.mbt` | code review + `git diff` 检查示例项目运行前后 |
| DC-3 | 不把 wasm 用于 SSR | code review：`resolveBackend` 分支 + 单测/手测 `vite build --ssr` |
| DC-4 | 单一 MoonBit 模块根 | `moon build` 的 `cwd` 恒为 `moon.mod` 所在目录 |
| DC-5 | 插件运行时零第三方依赖 | `package.json` 的 `dependencies` 为空（`vite` 走 peer） |
| DC-6 | 产物发现只走 `--output-json` | 见 DC-1 |

### 15.3 回归底线（改动现有文件的范围）

- `examples/moonbit/moon.mod`、`examples/moonbit/cmd/vite_moonc/**`、`examples/moonbit/packages/vite_moonc_lib/**`：**不改**（除非实现阶段明确追加 `add` 演示函数）；
- `examples/moonbit/justfile.nu`：只新增 `web:*` recipe，不修改既有 `main run*` / `main test` / `main fmt`；
- `examples/moonbit/main.ts`：保留原样（它是 MoonBit CLI 的验证脚本），插件不依赖它；
- 根 `src/**` 与 `package.json`：插件本体，实现阶段可迭代。

---

## 16. 开放问题（需用户/架构验收人拍板）

1. **插件包名**：`vite-plugin-moonc`（本文采用）vs `vite-plugin-moonbit`。前者与仓库名一致，后者更直白；重命名成本低但要在实现前定。
2. **默认后端**：默认取 `js`（兼容性最好）；wasm-gc 性能更好但要求现代浏览器，可显式开启。
3. **是否要求 `#export_name`**：本文把它作为导出契约（与 moon 官方推荐一致，`link.*.exports` 已标记 deprecated）。若团队想兼容旧写法，需要额外的解析分支。
4. **`wasm-linear` 是否纳入 P1**：取决于是否有非浏览器宿主需求。
5. **类型生成的性能**：每次构建后扫描 `.mbt` + `.mbti` 的耗时未实测；若大项目明显变慢，需要增量（按 mtime 缓存）。

---

## 附录 A：实测原始记录

```powershell
# 版本
$ moon version
moon 0.1.20261126 (ccd306a 2026-11-26)

# 以下 moon 命令均以 MoonBit 模块根为工作目录（重构后为 examples/moonbit）
$ cd examples/moonbit

# 1) js 后端（foreign_library）—— 纯 ESM，具名导出
$ moon build --target js --release --output-json packages/vite_moonc_lib
{"$message_type":"artifact","package":"itang/vite-moonc/packages/vite_moonc_lib","target_backend":"js",
 "path":"D:\\test\\t1201\\vite-moonc\\_build\\js\\release\\build\\packages\\vite_moonc_lib\\vite_moonc_lib.js"}
$ Select-String ... vite_moonc_lib.js -Pattern '^export'
export { _M0FP45itang12vite_2dmoonc8packages16vite__moonc__lib5hello as hello,
         _M0FP45itang...10createUser as createUser, ... }

# 2) wasm-gc 后端
$ moon build --target wasm-gc --release --output-json packages/vite_moonc_lib
{"$message_type":"artifact",...,"target_backend":"wasm-gc",
 "path":"...\\_build\\wasm-gc\\release\\build\\packages\\vite_moonc_lib\\vite_moonc_lib.wasm"}

# 模块导入导出（用自写解析脚本读 import section）
imports: "_" 下的字符串字面量 global (ref const)
         "wasm:js-string" 的 length / charCodeAt / fromCharCodeArray
exports: get_age, get_name, createUser, hello

# 3) Node 实例化尝试（失败，证明 SSR 必须走 js）
$ node loader-probe2.mjs ...\\vite_moonc_lib.wasm
builtins option failed: WebAssembly.instantiate(): Import #0 "_": module is not an object or function

# 4) 线性 wasm
$ moon build --target wasm packages/vite_moonc_lib
exports: get_age, get_name, createUser, hello   # 无 memory 导出

# 5) 编译错误诊断（--output-json）
{"$message_type":"diagnostic","level":"error","error_code":4074,"path":"...\\_tmp_bad.mbt",
 "loc":"1:4-1:10","message":"Missing type annotation for the return value.","context":"1 |fn broken( -> Int {\n"}
```

## 附录 B：`moon.pkg` 相关配置键（来自官方 JSON schema，节选）

```jsonc
{
  "pkgtype": { "kind": "library" },            // library | executable | foreign_library
  "link": {
    "js":       { "format": "esm" },           // esm | cjs | iife
    "wasm":     { "export-memory-name": "memory" },
    "wasm-gc":  { "use-js-builtin-string": true,
                  "imported-string-constants": "_",
                  "export-memory-name": "memory" }
  },
  "supported-targets": "+js+wasm-gc"
}
```

要点：
- `link.*.exports` 已标注 **deprecated**，新增导出请用 `#export_name`；
- `#export_name` 的作用域是**产出该 artifact 的包**，依赖包上的导出不会传递到下游包，因此导出包装函数必须写在与 artifact 同一个包里。

## 附录 C：参考资料

- MoonBit 包配置（`moon.pkg`、`pkgtype`、link options）：https://docs.moonbitlang.com/en/latest/toolchain/moon/package.html
- `moon.pkg` JSON schema（含 `JsLinkConfig.format`、`WasmGcLinkConfig`）：https://github.com/moonbitlang/moon/blob/main/crates/moonbuild/template/pkg.schema.json
- JS String Builtins 与 `importedStringConstants` 加载方式：https://www.moonbitlang.com/blog/js-string-builtins
- MDN Imported global string constants：https://developer.mozilla.org/en-US/docs/WebAssembly/Guides/Imported_string_constants
- Vite 插件 API：https://vite.dev/guide/api-plugin
- Vite Environment API（`hotUpdate`、`this.environment`、`perEnvironmentStartEndDuringDev`）：https://vite.dev/guide/api-environment-plugins
