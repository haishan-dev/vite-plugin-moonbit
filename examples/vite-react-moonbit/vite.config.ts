import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import moonbit from '@haishan-dev/vite-plugin-moonbit'

const BACKENDS = ['js', 'wasm', 'wasm-gc'] as const
type Backend = (typeof BACKENDS)[number]

// MoonBit module dependencies come from moonbit.dependencies in package.json;
// application code imports them with the bare package name "<module>/<pkg>".
export default defineConfig(({ mode }) => {
  // Select the backend with vite --mode js|wasm|wasm-gc
  const backend: Backend = BACKENDS.includes(mode as Backend) ? (mode as Backend) : 'js'

  return {
    plugins: [
      react(),
      moonbit({
        backend,
        // Put type declarations in src so tsconfig's include: ["src"] picks them up automatically
        types: { outFile: 'src/moonbit-env.d.ts' },
      }),
    ],
    build: {
      // The wasm-gc TLA loading entry needs top-level await
      target: 'esnext',
      // Unified output directory, split by backend: dist/js, dist/wasm, dist/wasm-gc
      outDir: `dist/${backend}`,
      emptyOutDir: true,
    },
  }
})
