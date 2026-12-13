import { expect, test } from '@playwright/test'

for (const touch of [false, true]) {
  test(
    (touch ? 'Touch' : 'Keyboard') + ' hops, splash, retry and saved best stay offline',
    async ({ browser, baseURL }) => {
      const page = await browser.newPage({
        viewport: touch ? { width: 360, height: 740 } : { width: 1180, height: 740 },
        hasTouch: touch,
        isMobile: touch,
      })
      try {
        const unexpected: string[] = []
        const blocks: string[] = []
        await page.routeWebSocket('**/*', (ws) => {
          unexpected.push('socket')
          ws.close()
        })
        await page.route('**/*', (r) => {
          const url = r.request().url()
          if (url.startsWith(baseURL! + '/blocks/')) blocks.push(url)
          if (url.startsWith(baseURL! + '/') && !/\.wasm|\/(App|session|accounts)-/.test(url))
            return r.continue()
          unexpected.push(url)
          return r.abort()
        })
        await page.goto(baseURL + '/?pond')
        const game = page.locator('canvas[data-pond]')
        await expect(game).toHaveAttribute('data-state', 'ready')
        expect(blocks).toHaveLength(2)
        const hop = () => (touch ? game.tap() : page.keyboard.press('Space'))
        await expect(page.getByRole('button', { name: 'Stream game' })).not.toBeVisible()
        if (touch) {
          await page.getByTestId('touch-overlay-trigger').tap()
        } else {
          await page.keyboard.press('Shift+Tab')
        }
        await expect(page.getByRole('button', { name: 'Stream game' })).toBeVisible()
        await page.getByRole('button', { name: 'Stream game' }).click()
        await expect(game).toHaveAttribute('data-paused', 'true')
        await page.getByRole('button', { name: 'Close', exact: true }).click()
        await expect(page.getByRole('button', { name: 'Stream game' })).not.toBeVisible()
        await hop()
        await expect(game).toHaveAttribute('data-score', '1')
        // Wait for the next unsafe window to begin, so input lands well inside it.
        await expect(game).toHaveAttribute('data-safe', 'true')
        await expect(game).toHaveAttribute('data-safe', 'false')
        await hop()
        await expect(game).toHaveAttribute('data-state', 'splash')
        await expect.poll(() => page.evaluate(() => localStorage.getItem('iris-games.pond.best'))).toBe('1')
        await expect(async () => {
          await hop()
          await expect(game).not.toHaveAttribute('data-state', 'splash', { timeout: 350 })
        }).toPass({ timeout: 4000 })
        await expect(game).toHaveAttribute('data-state', 'play')
        await page.reload()
        await expect(game).toHaveAttribute('data-state', 'ready')
        expect(await page.evaluate(() => localStorage.getItem('iris-games.pond.best'))).toBe('1')
        expect(unexpected).toEqual([])
      } finally {
        await page.close()
      }
    },
  )
}
