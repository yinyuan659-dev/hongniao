import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 平台后台（电脑上用的管理后台）。线上地址 https://gphnai.com/admin/ ，所以打包出来的资源都带 /admin/ 前缀。
// 本机 npm run dev 时接口转到线上服务器（后台接口都要管理员登录，本机没有后端）。
export default defineConfig({
  base: '/admin/',
  plugins: [react()],
  server: {
    port: 5181,
    proxy: {
      '/api': { target: 'https://gphnai.com', changeOrigin: true },
      '/res': { target: 'https://gphnai.com', changeOrigin: true },
    },
  },
  build: { outDir: 'dist' },
});
