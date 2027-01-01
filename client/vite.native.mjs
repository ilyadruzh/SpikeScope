import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  publicDir: false,
  build: {
    outDir: 'native-dist',
    rollupOptions: {
      input: 'native.html',
      output: {
        entryFileNames: 'app.js',
        assetFileNames: '[name][extname]',
        inlineDynamicImports: true,
      },
    },
    cssCodeSplit: false,
  },
});
