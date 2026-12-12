import { defineConfig } from 'vite'
import { materialsPlugin } from './scripts/pack'
import { svelte } from '@sveltejs/vite-plugin-svelte'

export default defineConfig({
  plugins: [svelte(), materialsPlugin()],
  base: './',
  build: { target: 'es2022' },
})
