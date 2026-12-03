import { defineConfig } from 'vite'
import moonbit from '@haishan-dev/vite-plugin-moonbit'

// Rabbita renders through the DOM, so this example only uses the js backend.
// The MoonBit package is a foreign_library that exports mountApp(); main.ts calls it.
export default defineConfig({
  plugins: [
    moonbit({
      backend: 'js',
      types: { outFile: 'moonbit-env.d.ts' },
    }),
  ],
  build: {
    target: 'esnext',
    outDir: 'dist/js',
    emptyOutDir: true,
  },
})
