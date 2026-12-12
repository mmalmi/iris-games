import { defineConfig } from 'vite'
import { packsPlugin } from './scripts/pack'
import { svelte } from '@sveltejs/vite-plugin-svelte'

export default defineConfig(({ command, isPreview }) => ({
  plugins: [svelte(), !isPreview && packsPlugin(command === 'serve' ? process.env.IRIS_GAME_DIR : undefined)],
  base: './',
  build: { target: 'es2022' },
}))
