import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.routeWebSocket('**/*', (socket) => {
    if (socket.url().includes('/fips')) return socket.close()
    socket.onMessage((raw) => {
      const [type, id] = JSON.parse(String(raw))
      if (type === 'REQ') socket.send(JSON.stringify(['EOSE', id]))
    })
  })
  await page.route(/^https:/, (route) => route.abort())
})

test('drag the split log, coast on release, stop and reset with the keyboard', async ({ page }) => {
  await page.goto('/create')
  await page.getByRole('button', { name: 'Browse 3D items' }).click()
  const dialog = page.getByRole('dialog', { name: 'Item catalog' })
  await expect(dialog.getByRole('heading', { name: 'Log bench' })).toBeVisible()
  await expect(dialog.getByRole('slider')).toHaveCount(0)
  const canvas = dialog.locator('canvas[aria-label="Game model preview"]')
  await expect(canvas).toBeVisible()
  // Observe actual draws, without forcing a GPU readback every animation frame.
  await canvas.evaluate((el) => {
    const gl = (el as HTMLCanvasElement).getContext('webgl2')!
    const draw = gl.drawElements.bind(gl)
    gl.drawElements = (...args) => {
      const program = gl.getParameter(gl.CURRENT_PROGRAM)
      for (const axis of ['angle', 'tilt']) {
        el.setAttribute('data-' + axis, String(gl.getUniform(program, gl.getUniformLocation(program, axis)!)))
      }
      draw(...args)
    }
  })
  const box = (await canvas.boundingBox())!
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 76, y + 34, { steps: 4 })
  const dragged = await canvas.getAttribute('data-angle')
  expect(Number(dragged)).toBeGreaterThan(-0.4)
  expect(Number(await canvas.getAttribute('data-tilt'))).toBeGreaterThan(0.3)
  await page.mouse.up()
  await expect.poll(() => canvas.getAttribute('data-angle')).not.toBe(dragged)
  await page.mouse.click(x, y)
  await canvas.press('Home')
  await expect(canvas).toHaveAttribute('data-angle', '-0.5')
  await canvas.press('ArrowLeft')
  expect(Number(await canvas.getAttribute('data-angle'))).toBeLessThan(-0.5)
})

test('switch models without blanking the canvas, moving the list or saving a stale selection', async ({ page }) => {
  await page.goto('/create')
  await page.getByRole('button', { name: 'Browse 3D items' }).click()
  const dialog = page.getByRole('dialog', { name: 'Item catalog' })
  const list = dialog.getByTestId('items-list')
  const canvas = dialog.getByLabel('Game model preview')
  await expect(canvas).toBeVisible()
  await expect(list.locator('strong')).toHaveText(['Log bench', 'Oak door', 'Timber doorway', 'Silver mirror'])
  await expect(list.locator('img')).toHaveCount(4)
  await list.locator('img').evaluateAll(imgs => Promise.all(imgs.map(img => (img as HTMLImageElement).decode())))
  const old = await canvas.elementHandle()
  let resume!: () => void
  const delayed = new Promise<void>(resolve => { resume = resolve })
  await page.route('**/oak-door*.glb', async route => {
    await delayed
    await route.continue()
  })
  const start = await list.boundingBox()
  await list.getByRole('button', { name: /Oak door/ }).click()
  await expect(dialog.locator('section')).toHaveAttribute('aria-busy', 'true')
  await expect(dialog.locator('section')).toHaveJSProperty('inert', true)
  await expect(canvas).toBeVisible()
  expect(await list.boundingBox()).toEqual(start)
  await list.getByRole('button', { name: /Silver mirror/ }).click()
  await expect(dialog.getByRole('heading', { name: 'Silver mirror' })).toBeVisible()
  resume()
  await expect(dialog.locator('section')).toHaveAttribute('aria-busy', 'false')
  expect(await old!.evaluate(el => el.isConnected)).toBe(true)
  expect(await list.boundingBox()).toEqual(start)
  await expect(list.locator('[aria-pressed=true] strong')).toHaveText('Silver mirror')
})
