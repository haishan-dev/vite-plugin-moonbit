# 踩坑记录：Windows 上 moon 安装依赖时的 rename 竞争（v0.0.3 修复）

> 现象：全新项目 `d new` → `bun install` → `bun run dev`，浏览器首次打开时报
> `MoonBit build failed ... When installing packages ... 拒绝访问 (os error 5)`，刷新后恢复正常。
> 该问题与并发、杀毒软件、IDE 无关；根因是 **Vite 自己的文件监听器在 moon 的暂存目录里持有 watch 句柄，导致 moon 的目录 rename 被 Windows 拒绝**。

## 1. 现象与错误链

```
[vite-plugin-moonbit] MoonBit build failed (exit 4294967295): moon build --target js --output-json src/hello_mbt
Error: Failed to resolve the module dependency graph
Caused by:
    0: When installing packages
    1: 拒绝访问。 (os error 5)
```

特征：

- 只在**首次安装依赖**时出现（`.mooncakes` 为空）；刷新后通常恢复正常；
- 同一个项目里 `hello_mbt`、`markdown_lib` 等包会先后各失败一次；
- 偶发，同样的命令直接跑 `moon build` 有时成功；
- 有时表现为 `目录不是空的 (os error 145)`。

## 2. 已排除的假设

| 假设 | 结论 |
| --- | --- |
| 插件并发拉起多个 moon 构建 | 排除。插件内 `BuildScheduler` 用 `chain` 串行；实测同时启动 2~3 个 `moon build`（干净 `.mooncakes`）6 轮，0 失败（`.moon-lock` 文件锁会串行化安装） |
| 杀毒软件实时扫描 | 排除为主因。Defender 实时保护当时是关闭的，排除目录也无效；Procmon 里除 `node.exe`/`moon.exe` 外没有其他进程访问 `.mooncakes` |
| OpenIDEA / 编辑器扩展 | 排除（关闭后仍复现） |
| `TempDir` 残留 `.source-*` 目录 | 不能作为句柄证据：强杀进程时 TempDir 本来就不会清理 |

## 3. 根因

### 3.1 moon 的安装方式

`moon` 安装依赖时（`crates/mooncake/src/dependency_source/project.rs` 的 `sync`）：

1. 解压归档到 `.mooncakes/.source-XXXX`（`tempfile::Builder::tempdir_in`）；
2. 读取暂存目录里的 `moon.mod`；
3. 若目标目录已存在则 `remove_dir_all`；
4. `std::fs::rename(staging, .mooncakes/<user>/<pkg>)` 发布。

第 4 步在 Windows 上走 `MoveFileExW`。

### 3.2 Windows 的 rename 语义（实测）

用 P/Invoke 直接验证 `MoveFileExW` 的行为：

| 场景 | 结果 |
| --- | --- |
| 无任何句柄 | 成功 |
| 暂存目录**本身**被 `fs.watch` / 打开 | 成功（句柄允许 delete 时） |
| 暂存目录**内部任意文件**被打开（即使 `FILE_SHARE_READ\|WRITE\|DELETE` 全共享） | **ERROR_ACCESS_DENIED (5)** |
| 暂存目录**内部任意子目录**被 `fs.watch` | **ERROR_ACCESS_DENIED (5)** |
| 目标目录已存在（`ReplaceIfExists`） | **5**（目标非空时也可能是 145） |

也就是说：**rename 一个目录时，只要它的子树里还有任何打开的句柄，Windows 就会拒绝**，与句柄的共享模式无关。

### 3.3 谁在暂存目录里持有句柄：Vite 的 chokidar

Vite dev server 的 `server.watcher`（chokidar）会递归监听项目根目录。moon 解压时，`.mooncakes/.source-XXXX` 下会瞬间出现 `src/`、`ci/`、`tools/` 等子目录，chokidar 扫描到这些新目录后会立即给它们挂 `fs.watch` 句柄。

Procmon（过滤 `Path contains .mooncakes`）捕获到的证据：

- 失败事件：`moon.exe` `SetRenameInformationFile` / `SetRenameInformationEx` → `ACCESS DENIED`，目标 `riantr\moonbit_markdown`；
- 失败瞬间，`node.exe`（Vite dev server）在 `.source-XXXX\ci`、`\src`、`\tools` 上存在活跃的 `NotifyChangeDirectory`（说明 watch 句柄仍在）；
- 同一次 sync 中另一个包改名成功的那一刻，chokidar 恰好还没给它的子目录挂上 watch。

时间窗口只有几十到几百毫秒，因此表现为偶发；依赖装好之后不再解压/rename，所以刷新即可恢复。

## 4. 修复（v0.0.3）

### 4.1 根因修复：不让 Vite 监听生成目录

在插件的 `config` hook 中注入（见 `src/index.ts`）：

```ts
return {
  server: {
    fs: { allow: merged },
    watch: { ignored: ['**/.mooncakes/**', '**/_build/**'] },
  },
}
```

Vite 的 `mergeConfig` 对数组是拼接，不会覆盖用户自己配置的 `server.watch.ignored`。`.mooncakes`/`_build` 都是生成物，插件从不通过 Vite 提供它们，忽略后不影响功能。

> 注意：忽略 `_build` 同时也关闭了 Vite 对产物文件的监听，所以热更新时插件会把对应的产物模块节点一并放进 `hotUpdate` 的返回列表。Vite 会给它打上 HMR 时间戳，虚拟 API 模块就会重新生成 `export * from ".../hello_mbt.js?t=..."`，浏览器才会重新加载产物；否则浏览器会复用旧的产物模块，表现为“改了 `.mbt` 页面不更新”。

### 4.2 兜底：瞬时安装失败重试

仍可能有其他进程（实时扫描、索引器、其他 watcher）在安装窗口读文件，因此 `src/moon-cli.ts` 增加了有限重试：

- 只对文件锁/访问冲突判定的重试：`os error 5|32|145`、`access is denied`、`being used by another process` 及对应中文文案；
- 编译错误（有结构化 diagnostics）、网络/版本/配置错误**不重试**，立即失败；
- 间隔 `500 / 1500 / 3000ms`，共 4 次尝试，每次重试都会 `warn` 说明原因。

## 5. 复现与验证方法

### 5.1 不依赖 moon 的最小复现（推荐）

启动带 watcher 的 Vite dev server 后，用脚本模拟 moon 的发布动作：

1. 创建 `.mooncakes/.source-probe-<n>/`，里面建 `src/`、`ci/`、`tools/` 和几个文件；
2. 等待约 400ms（让 chokidar 挂上 watch）；
3. `fs.renameSync('.source-probe-<n>', 'target-<n>')`。

修复前：`EPERM`（Windows 的 `ERROR_ACCESS_DENIED`），后续 `rm -rf` 还可能报 `ENOTEMPTY`；
修复后：全部成功。

### 5.2 用 Procmon 定位

1. 管理员运行 Procmon，`Filter → Path contains .mooncakes → Include`；
2. 删掉 `.mooncakes`，跑 `bun run dev` 复现；
3. 查看 `SetRenameInformationFile` 失败事件之前的 `CreateFile` / `NotifyChangeDirectory`，进程名不是 `moon.exe` 的那个就是持有句柄者。

> 提示：系统 Restart Manager（`RmGetList`）看不到“全共享”的读句柄，不能用它抓这类问题。

## 6. 给其他工具/插件作者的启示

- 在“被递归监听的项目目录”里创建临时目录再 rename 发布会踩同样的坑；能换到监听范围之外（如系统临时目录）就换；
- 无法避免时，让监听方忽略生成目录（本插件的做法），或把 rename 失败当作可重试的瞬时错误；
- Windows 上 `os error 5` 不一定代表权限配置错误，也可能只是**目录子树里还有打开的句柄**。
