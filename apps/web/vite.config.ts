import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5180,
    proxy: { '/api': { target: process.env.CURSE_API ?? 'http://localhost:8820', changeOrigin: true } },
  },
  build: { outDir: 'dist', chunkSizeWarningLimit: 2000 },
});
