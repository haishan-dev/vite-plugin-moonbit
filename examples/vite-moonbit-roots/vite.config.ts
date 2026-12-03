import { defineConfig } from 'vite'
import moonbit from '@haishan-dev/vite-plugin-moonbit'

const BACKENDS = ['js', 'wasm', 'wasm-gc'] as const
type Backend = (typeof BACKENDS)[number]

// The second root is not under the Vite root's moon module, so it must be listed explicitly.
export default defineConfig(({ mode }) => {
  const backend: Backend = BACKENDS.includes(mode as Backend) ? (mode as Backend) : 'js'

  return {
    plugins: [moonbit({ backend, roots: ['.', './external'] })],
    build: {
      target: 'esnext',
      outDir: `dist/${backend}`,
      emptyOutDir: true,
    },
  }
})
