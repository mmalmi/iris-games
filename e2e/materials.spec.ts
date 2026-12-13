import { test, expect } from '@playwright/test'
import sources from '../src/materials/sources.json' with { type: 'json' }

for (const damaged of [false, true]) {
  test(
    damaged
      ? 'a missing normal map affects only one finish'
      : 'art loads on landing and is reused between planets',
    async ({ page, baseURL }) => {
      const errors: string[] = []
      const blocks: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      page.on('request', (req) => {
        if (req.url().includes('/blocks/')) blocks.push(req.url())
      })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      if (damaged) {
        const file = sources.files.find((item) => item.file === 'old_planks_02_nor_gl.webp')!
        await page.route('**/blocks/' + file.sha256, (route) => route.abort())
      }
      await page.addInitScript(() => {
        const gl = WebGL2RenderingContext.prototype
        gl.texSubImage3D = new Proxy(gl.texSubImage3D, {
          apply(upload, context, args) {
            const layer = args[4] as number
            const result = Reflect.apply(upload, context, args)
            document.body.dataset.uploads = String(Number(document.body.dataset.uploads ?? 0) | (1 << layer))
            return result
          },
        })
      })
      const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
      await page.goto('/')
      await expect(page.locator('main[data-ready=true]')).toBeVisible()
      // The public Haps manifest and the starter planets precede surface art.
      expect(blocks).toHaveLength(2)
      blocks.length = 0
      await click('Land')
      const mask = damaged ? 0xff3 : 0xfff
      await expect(page.locator('body')).toHaveAttribute('data-uploads', String(mask))
      expect(blocks).toHaveLength(1 + sources.files.length)
      for (const path of blocks) expect(path.startsWith(baseURL + '/blocks/')).toBe(true)
      if (!damaged) {
        await click('Orbit')
        await click('Amethyst')
        await click('Land')
        await page.waitForSelector('canvas[data-view=surface]')
        expect(blocks).toHaveLength(1 + sources.files.length)
      }
      expect(
        await page.locator('canvas').evaluate((c: HTMLCanvasElement) => c.getContext('webgl2')!.getError()),
      ).toBe(0)
      expect(errors).toEqual([])
    },
  )
}
