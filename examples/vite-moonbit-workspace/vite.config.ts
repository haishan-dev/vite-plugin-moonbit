import { defineConfig } from 'vite'
import moonbit from '@haishan-dev/vite-plugin-moonbit'

const BACKENDS = ['js', 'wasm', 'wasm-gc'] as const
type Backend = (typeof BACKENDS)[number]

// This Vite root is the workspace root: moon.work lists "." (root module) and "./mod_greeter".
export default defineConfig(({ mode }) => {
  const backend: Backend = BACKENDS.includes(mode as Backend) ? (mode as Backend) : 'js'

  return {
    plugins: [moonbit({ backend })],
    build: {
      target: 'esnext',
      outDir: `dist/${backend}`,
      emptyOutDir: true,
    },
  }
})
