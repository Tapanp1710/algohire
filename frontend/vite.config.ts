import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const target = (port: number) => ({ target: `http://localhost:${port}`, changeOrigin: true, rewrite: (p: string) => p.replace(/^\/api\/[a-z]+/, '') });

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api/workflow': target(4001),
      '/api/issuance': target(4002),
      '/api/verification': target(4003),
    },
  },
});
