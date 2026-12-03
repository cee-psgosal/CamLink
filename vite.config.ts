import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Builds the dashboard into dist/web; the API server (dist/server) serves it on :3010.
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: '../dist/web', emptyOutDir: true },
});
