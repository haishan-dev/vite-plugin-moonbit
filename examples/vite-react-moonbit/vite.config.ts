import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import moonc from '@haishan-dev/vite-plugin-moonbit'

const BACKENDS = ['js', 'wasm', 'wasm-gc'] as const
type Backend = (typeof BACKENDS)[number]

// MoonBit 模块依赖来自 package.json 的 moonbit.dependencies，
// 业务代码直接用 "<module>/<pkg>" 裸包名 import。
export default defineConfig(({ mode }) => {
  // 用 vite --mode js|wasm|wasm-gc 选择后端；MOONC_BACKEND 环境变量优先级更高
  const requested = process.env.MOONC_BACKEND ?? mode
  const backend: Backend = BACKENDS.includes(requested as Backend)
    ? (requested as Backend)
    : 'js'

  return {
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
  }
})
