# @haishan-dev/vite-plugin-moonbit

[![CI](https://github.com/haishan-dev/vite-plugin-moonbit/actions/workflows/ci.yml/badge.svg)](https://github.com/haishan-dev/vite-plugin-moonbit/actions/workflows/ci.yml)

A Vite plugin that brings MoonBit into the normal Vite workflow: import MoonBit packages from TS/JS with plain module specifiers, and let `vite dev` / `vite build` compile them on demand.

Supported backends: `js` (default) and `wasm-gc`. The linear-memory `wasm` backend is planned for P2 and is not implemented yet.

Design document (Chinese): [docs/vite-plugin-moonbit-design.md](docs/vite-plugin-moonbit-design.md)

Known pitfall (Chinese): [docs/windows-mooncakes-rename-race.md](docs/windows-mooncakes-rename-race.md)

中文文档：[README_zh.md](README_zh.md)

## Requirements

- Node.js >= 20.19
- MoonBit toolchain `moon` >= 0.1.20261126 (requires `moon build --output-json`)
- `wasm-gc` in the browser requires JS String Builtins (Chrome 131+). Use the `js` backend for Node/SSR.

## Installation

```bash
npm i -D @haishan-dev/vite-plugin-moonbit
```

`vite` >= 6 is a peer dependency.

## Quick start

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import moonbit from '@haishan-dev/vite-plugin-moonbit'

export default defineConfig({
  // Defaults to the "js" backend; pass { backend: 'wasm-gc' } when needed.
  plugins: [moonbit()],
})
```

MoonBit modules are discovered automatically from `moon.work` / `moon.mod`; there is nothing to declare in `package.json`.

- Single module: run Vite in the module root (or a subdirectory), no configuration needed.
- Workspace: add a `moon.work` listing members. `"."` is supported for a module at the workspace root:

```toml
members = [".", "./mod_greeter"]
```

- Modules outside the Vite root (or not reachable from the default search root): list them explicitly with `roots`, relative to the Vite root:

```ts
moonbit({ roots: ['.', '../shared'] })
```

Each root is searched upward for `moon.work` / `moon.mod`, bounded by the repository root (nearest `.git`). Then import packages by `<module>/<package>`:

```ts
import { hello } from 'itang/hello_lib/hello_mbt'
```

A package declared at the module root (`moon.pkg` next to `moon.mod`) is imported by the module name alone:

```ts
import { greet } from 'username/hello-mbt'
```

Notes:

- A package must be a `foreign_library` and export functions via `#export_name` to be importable. This is a MoonBit toolchain constraint, not a plugin setting: the `js` artifact only exports `#export_name` functions, and plain `library` packages produce no standalone `.js` output.
- mooncakes dependencies (e.g. `riantr/moonbit_markdown`) belong in `moon.mod`. To expose their APIs to TS/JS, add a local `foreign_library` wrapper package, such as `src/markdown_lib` in the example.

## Module discovery

The plugin resolves modules once when Vite starts:

```text
options.roots (default: ['.'], relative to the Vite root)
        │
        ▼
resolve every root; merge the results by module directory
        │
        ▼
for each root: walk upward, bounded by the repository root (nearest .git)
        │
        ├─ moon.work found
        │     ├─ parse members = [".", "./mod_a", ...]
        │     ├─ every member directory must contain moon.mod
        │     ├─ "." registers the workspace root as a module too
        │     ├─ nearest moon.mod is missing, is the workspace root, or is a member?
        │     │     └─ yes → register all members; build cwd = workspace root
        │     └─ no  → fall back to that nearest moon.mod
        │
        ├─ moon.mod found
        │     └─ register one module; build cwd = module root
        │
        └─ neither
              └─ error with the searched range
```

| Situation | Result | Build cwd |
| --- | --- | --- |
| `moon.mod` only | Single module | Module root |
| `moon.work`, nearest `moon.mod` is a member | All members | Workspace root |
| `moon.work`, nearest `moon.mod` is not a member | That module only | Module root |
| `"."` listed in `members` | Workspace root is also a module | Workspace root |
| Workspace root has `moon.mod` but `"."` is missing | Root module skipped, warning | Workspace root |
| No `moon.work` / `moon.mod` within the boundary | Error | — |

Duplicate module directories are merged. When the same module is also reachable as a standalone root, the workspace build root is preferred.

Imports are resolved lazily by the longest module-name prefix:

```text
import "demo/greeter/greeter"
        │
        ▼
longest module-name prefix match
        │
        ├─ bare module name → root package: <source>/moon.pkg
        └─ <module>/<pkg>   → <source>/<pkg>/moon.pkg
                │
                ▼
        pkgtype(kind: "foreign_library")?
                ├─ no  → error
                └─ yes → moon build on demand in the unit cwd
```

`<source>` is the `source` field in `moon.mod` (default `"."`).

## How it works

- When an import matches a discovered MoonBit module package, the plugin runs `moon build --target <backend>` and records the artifact paths from `--output-json`. In a workspace, builds run at the workspace root so all members share one `_build`.
- `js`: the virtual module re-exports the compiled `.js`, so Vite bundles it like ordinary code.
- `wasm-gc`: the virtual module contains a loader. In dev the `.wasm` is served from `/__moonbit/wasm/...`; in build it is emitted as a hashed asset.
- Type declarations are written to `moonbit-env.d.ts` (configurable). The `js` backend reuses MoonBit's official `.d.ts`; `wasm-gc` is generated from the package `.mbti`.

## Configuration

```ts
moonbit({
  backend: 'js',
  profile: { dev: 'debug', build: 'release' },
  types: { outFile: 'src/moonbit-env.d.ts' },
})
```

| Option | Default | Description |
| --- | --- | --- |
| `roots` | `['.']` | Candidate project roots relative to the Vite root; each is searched upward for `moon.work` / `moon.mod` |
| `backend` | `'js'` | `'js'` / `'wasm-gc'` / `'auto'` (`auto` = wasm-gc for client, js for SSR) |
| `profile` | `{ dev: 'debug', build: 'release' }` | `moon build` profile; `build` adds `--release` |
| `types` | `true` | `false` disables declarations; `{ outFile }` changes the output path |
| `watch` | `{ debounce: 80 }` | dev rebuild debounce; `false` disables watching |
| `ssr` | `'auto'` | SSR strategy: `'js'` / `'error'`; wasm-gc is rejected for SSR |
| `wasm.loadMode` | `'tla'` | `'tla'` exports the module directly; `'manual'` exports `init()` |
| `wasm.builtins` | `true` | Enable JS String Builtins |
| `wasm.importedStringConstants` | `'_'` | Must match the module name in `moon.pkg` |
| `moonBin` | `'moon'` | Path to the `moon` executable |
| `extraArgs` | `[]` | Extra arguments for `moon build`, e.g. `['--deny-warn']` |
| `targetDir` | none | `--target-dir`; defaults to reusing the repo `_build` cache |
| `timeout` | `120000` | Build timeout in ms |
| `logLevel` | `'info'` | `'silent'` / `'info'` / `'debug'` |

## Backends

One build produces one backend.

| Backend | Output | Use case |
| --- | --- | --- |
| `js` (default) | Plain JS, no `.wasm` | Everywhere, including Node/SSR |
| `wasm-gc` | `.wasm` + loader | Browsers with JS String Builtins |

Select the backend through the plugin option. The example project maps `vite --mode js|wasm-gc` to the option; that mapping lives in the example's `vite.config.ts`, not in the plugin.

## Hot updates

- Editing `.mbt`, `moon.pkg`, or `moon.mod` triggers an incremental rebuild.
- Only packages whose artifacts changed are invalidated, and their virtual modules are returned to Vite for HMR. Without an HMR boundary, Vite falls back to a full reload.
- MoonBit modules outside the Vite root are rebuilt and refreshed with a full page reload.

## Type declarations

- Generated at Vite startup and refreshed after builds; the default file is `<vite root>/moonbit-env.d.ts`.
- The file must be part of the TypeScript program, otherwise imports fail with `TS2307 Cannot find module '<module>/<package>'`. Add it to `tsconfig` (`include` / `files`), or point `types.outFile` into an included directory.
- `compilerOptions.types` does not affect it: that option only limits auto-loaded `@types/*` packages, while `.d.ts` files picked up through `include` are always part of the program.
- `skipLibCheck: true` is recommended so generated declarations (especially the `wasm-gc` ones derived from `.mbti`) cannot fail library checking.
- `js` declarations come from MoonBit's official `.d.ts`; `wasm-gc` declarations come from `.mbti` and cover a conservative subset. Complex struct/enum signatures are not fully modeled yet.
- The file is generated output: either commit it and keep it in sync, or leave it out of version control and generate it before typechecking. In CI, run `vite build` first — `tsc --noEmit` alone does not generate it.

A minimal `tsconfig.json`:

```json
{
  "compilerOptions": {
    "skipLibCheck": true
  },
  "include": ["src", "vite.config.ts"]
}
```

## Repository examples

Examples live in the repository only and are not included in the published package.

| Example | What it covers |
| --- | --- |
| [vite-react-moonbit](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-react-moonbit) | Single module; root package, subpackages, mooncakes wrapper, React UI |
| [vite-moonbit-workspace](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-moonbit-workspace) | `moon.work` with `"."` (root module) + a member module |
| [vite-moonbit-roots](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-moonbit-roots) | Multiple `roots`; imports a module outside the main module tree |
| [vite-rabbita-moonbit](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-rabbita-moonbit) | [Rabbita](https://github.com/moonbit-community/rabbita) counter mounted from TS via a `foreign_library` wrapper; js backend only |

Development commands in this repository:

```bash
npm install                                     # also builds dist/ via prepare
npm run dev                                     # build the plugin, then start the single-module example (js)
npm run dev:wasm-gc -w vite-moonbit-workspace   # workspace example (wasm-gc)
npm run build:js -w vite-moonbit-roots          # multiple-roots example
npm run build                                   # rebuild dist/ only
npm run typecheck                               # type-check the plugin
npm run typecheck:test                          # type-check the test suite
npm run lint                                    # oxlint (correctness, suspicious, perf)
npm run lint:fix                                # apply oxlint autofixes
npm run test                                    # unit + integration tests (Vitest)
npm run verify                                  # lint + full test suite
```

## Upgrading from 0.0.4

- `package.json` `moonbit.dependencies` is no longer read. Move local modules to `moon.work`, or point `roots` at their directories.
- `projectRoot` is replaced by `roots`; `roots: ['.']` is the default and still searches upward for `moon.mod`.
- Changing `moon.work` membership while `vite dev` is running requires a dev-server restart in this release.

## License

[MIT](LICENSE)
