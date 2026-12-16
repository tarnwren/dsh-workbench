import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// base 用相对路径，方便插件静态路由把 dist 挂到任意前缀下
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  // 项目本地固定 8982（跟 scripts/preview.mjs 同一个口）；占了就直接报错，别悄悄换口另起一个
  server: { port: 8982, strictPort: true },
  build: {
    outDir: 'dist',
  },
});
