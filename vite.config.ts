import { defineConfig } from 'vite'
import { packsPlugin } from './scripts/pack'
import { svelte } from '@sveltejs/vite-plugin-svelte'

const cleanCreatePreview = {
  name: 'clean-create-preview',
  configurePreviewServer(server: { middlewares: { use: (fn: (req: { url?: string }, res: unknown, next: () => void) => void) => void } }) {
    server.middlewares.use((req, _res, next) => {
      if (req.url === '/create' || req.url === '/create/') req.url = '/create.html'
      next()
    })
  },
}

export default defineConfig(({ command, isPreview }) => ({
  plugins: [
    svelte(),
    cleanCreatePreview,
    !isPreview && packsPlugin(command === 'serve' ? process.env.IRIS_GAME_DIR : undefined),
  ],
  base: './',
  build: { target: 'es2022' },
}))
