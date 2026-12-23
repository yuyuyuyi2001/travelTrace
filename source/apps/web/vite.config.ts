import { dirname, resolve } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { resolveApiEndpoint } from './config/endpoint';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// 只解析 API_HOST / API_PORT：进程变量优先，其次根目录 .env.local / .env。
// 无效值直接报稳定错误，避免 dev 代理静默连错端口。
const { target: API_TARGET } = resolveApiEndpoint({ repoRoot, processEnv: env });

// 开发服务器同源代理：前端只访问当前源，密钥与代理细节留在服务端。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: false },
      '/_AMapService': { target: API_TARGET, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
