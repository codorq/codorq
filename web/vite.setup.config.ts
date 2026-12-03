import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: 'web', plugins: [react()], base: '/',
  build: { outDir: 'setup-dist', emptyOutDir: true, rollupOptions: { input: fileURLToPath(new URL('./setup.html', import.meta.url)) } }
})
