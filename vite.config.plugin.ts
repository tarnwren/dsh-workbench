import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

// 打成单文件 IIFE：React 一起进去，由 DSH 的 __ModuleLoader__ 直接执行
export default defineConfig({
  plugins: [react()],
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: 'dist-plugin',
    emptyOutDir: true,
    lib: {
      entry: resolve(__dirname, 'src/plugin-entry.tsx'),
      formats: ['iife'],
      name: 'DSHWorkbench',
      fileName: () => 'plugin.js',
    },
    rollupOptions: {
      output: { inlineDynamicImports: true },
    },
  },
});
