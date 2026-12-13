import { test, expect, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function land(page: Page) {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  await button(page, 'Land').click()
  await page.waitForSelector('canvas[data-view=surface]')
}
const energy = async (page: Page) =>
  Number(await page.getByRole('meter', { name: 'Stamina' }).getAttribute('aria-valuenow'))

test('sprint spends stamina and recovers after running, a heavy pack slows the explorer', async ({
  page,
}) => {
  await land(page)
  await page.keyboard.press('c')
  await expect(page.getByText('Walking', { exact: true })).toBeVisible()
  await page.keyboard.down('Shift')
  await page.keyboard.down('w')
  try {
    await expect(page.getByText('Sprinting', { exact: true })).toBeVisible()
    await expect.poll(() => energy(page)).toBeLessThan(95)
  } finally {
    await page.keyboard.up('w')
    await page.keyboard.up('Shift')
  }
  await expect.poll(() => energy(page)).toBe(100)
  await page.keyboard.press('Tab')
  await button(page, 'Equip Crimson cloak').click()
  await expect(page.getByText('2.4 / 18 kg')).toBeVisible()
  await page.keyboard.press('i')
  await page.keyboard.press('b')
  await page.getByRole('button', { name: /^Piano/ }).click()
  await expect(button(page, 'Pick up')).toBeVisible()
  await page.keyboard.press('r')
  await expect(page.getByText('Overburdened', { exact: true })).toBeVisible()
  await page.keyboard.press('i')
  await button(page, 'Equip Traveler’s pack').click()
  await expect(page.getByText('20.4 / 32 kg')).toBeVisible()
  await button(page, 'Close').click()
  await expect(page.getByText('Overburdened', { exact: true })).toHaveCount(0)
})

test('tool shortcuts, outfit and custom assignments survive a reload; dropping clears references', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await land(page)
  await page.keyboard.press('1')
  await expect(button(page, 'Build with hammer')).toBeVisible()
  await page.keyboard.press('e')
  await expect(page.getByRole('heading', { name: 'Build here' })).toBeVisible()
  await button(page, 'Close').click()
  await page.keyboard.press('2')
  await button(page, 'Douse lantern').click()
  await expect(button(page, 'Light lantern')).toBeVisible()
  await page.keyboard.press('x')
  await expect(button(page, 'Light lantern')).toHaveCount(0)
  await page.keyboard.press('i')
  await button(page, 'Equip Wool cap').click()
  await button(page, 'Equip Fur-lined tunic').click()
  await button(page, 'Equip Soft moccasins').click()
  await button(page, 'Select Glow lantern').click()
  await page.keyboard.press('4')
  await button(page, 'Turn explorer').click()
  await expect(page.getByText('135', { exact: true })).toBeVisible()
  await button(page, 'Close').click()
  await page.keyboard.press('4')
  await expect(button(page, 'Douse lantern')).toBeVisible()
  await page.reload()
  await expect(button(page, 'Douse lantern')).toBeVisible()
  await expect(button(page, 'Quick slot 4, Glow lantern')).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'Inventory').click()
  for (const name of ['Wool cap', 'Fur-lined tunic', 'Soft moccasins'])
    await expect(button(page, 'Remove ' + name)).toBeVisible()
  await expect(button(page, 'Stow Glow lantern')).toBeVisible()
  await button(page, 'Close').click()
  await page.keyboard.press('q')
  await expect(button(page, 'Quick slot 4, empty')).toBeVisible()
  await expect(button(page, 'Use Glow lantern')).toBeVisible()
  await expect(button(page, 'Inventory')).toContainText('1')
  expect(errors).toEqual([])
})

test('small touch display supports the wardrobe, quick slots and joystick sprint together', async ({
  browser,
  baseURL,
}) => {
  const page = await browser.newPage({
    baseURL,
    isMobile: true,
    hasTouch: true,
    viewport: { width: 360, height: 740 },
  })
  try {
    await land(page)
    await button(page, 'Inventory').tap()
    await button(page, 'Equip Crimson cloak').tap()
    await button(page, 'Select Hammer').tap()
    await page.getByRole('button', { name: 'Bind slot 3' }).tap()
    await expect(page.getByRole('dialog')).toBeInViewport({ ratio: 1 })
    await button(page, 'Close').tap()
    await button(page, 'Quick slot 3, Hammer').tap()
    await expect(button(page, 'Build with hammer')).toBeInViewport()
    await button(page, 'Sprint').tap()
    const stick = (await button(page, 'Move').boundingBox())!
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: stick.x + stick.width / 2, y: stick.y + 8 }],
    })
    await expect.poll(() => energy(page)).toBeLessThan(94)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await button(page, 'Build with hammer').tap()
    await expect(page.getByRole('heading', { name: 'Build here' })).toBeVisible()
  } finally {
    await page.close()
  }
})
