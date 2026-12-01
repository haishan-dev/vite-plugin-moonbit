import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import moonc from '@haishan-dev/vite-plugin-moonbit'

const requested = process.env.MOONC_BACKEND
const backend: 'js' | 'wasm' | 'wasm-gc' =
  requested === 'js' || requested === 'wasm' || requested === 'wasm-gc' ? requested : 'wasm-gc'

// MoonBit 模块依赖来自 package.json 的 moonbit.dependencies，
// 业务代码直接用 "<module>/<pkg>" 裸包名 import。
export default defineConfig({
  plugins: [
    react(),
    moonc({
      backend,
      // 类型声明放进 src，随 tsconfig 的 include: ["src"] 自动生效
      types: { outFile: 'src/moonbit-env.d.ts' },
    }),
  ],
  build: {
    // wasm-gc 的 TLA 加载入口需要顶层 await
    target: 'esnext',
    // 统一产物目录，按后端分子目录：dist/js、dist/wasm、dist/wasm-gc
    outDir: `dist/${backend}`,
    emptyOutDir: true,
  },
})
