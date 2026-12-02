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

Declare local MoonBit modules in `package.json` (these are not npm dependencies):

```json
{
  "moonbit": {
    "dependencies": {
      "itang/hello_lib": "local:."
    }
  }
}
```

Then import them by `<module>/<package>`:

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

## How it works

- When a declared MoonBit package is imported, the plugin runs `moon build --target <backend>` and records the artifact paths from `--output-json`.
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
| `projectRoot` | nearest `moon.mod` from Vite root | MoonBit module root |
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
- `js` declarations come from MoonBit's official `.d.ts`; `wasm-gc` declarations come from `.mbti` and only cover basic types across the boundary.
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

## Repository example

The example is maintained in the repository only and is not included in the published package: [examples/vite-react-moonbit](https://github.com/haishan-dev/vite-plugin-moonbit/tree/main/examples/vite-react-moonbit).

```
examples/vite-react-moonbit/
├─ moon.mod              # module rooted here, source = "src"
├─ src/moon.pkg          # module root package, imported as "itang/hello_lib"
├─ src/root.mbt
├─ src/hello_mbt/        # MoonBit package (foreign_library)
├─ src/markdown_lib/     # wrapper around a mooncakes package
```

Development commands in this repository:

```bash
npm install
npm run build          # compile the plugin to dist/
npm run dev            # start the example (js backend)
npm run build:js       # build the example with js
npm run build:wasm-gc  # build the example with wasm-gc
npm run typecheck      # type-check the plugin
npm run typecheck:example
npm run typecheck:test # type-check the test suite
npm run test:example   # equals moon test --target wasm-gc
npm run test           # unit + integration tests (Vitest)
npm run test:unit      # pure functions and CLI parsing
npm run test:integration
npm run verify         # alias for npm run test
```

## License

[MIT](LICENSE)
