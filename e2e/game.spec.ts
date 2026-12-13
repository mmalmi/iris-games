import { test, expect, type Page } from '@playwright/test'
import { WebSocketServer } from 'ws'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true })
}
async function ready(page: Page, url = '/') {
  const now = Date.now()
  await page.goto(url)
  await expect(page.locator('main[data-ready=true]')).toBeVisible()
  await page.evaluate(
    () => new Promise<void>((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok()))),
  )
  console.log('first planet (ms)', Date.now() - now)
}
async function openShareLink(page: Page) {
  await button(page, 'Share planet').click()
  const field = page.getByLabel('Planet link')
  await expect(field).toHaveValue(/#nhash1/)
  return field.inputValue()
}
async function link(page: Page) {
  const url = await openShareLink(page)
  await button(page, 'Close').click()
  return url
}
test('walk on the globe, collect a star, jump, toss, save an object and travel back', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))
  await ready(page)
  await expect(page.getByRole('heading')).toHaveText('Mossfall')
  await page.screenshot({ path: 'test-results/orbit.png' })
  await button(page, 'Land').click()
  await expect(page.getByLabel('Stars collected')).toHaveText('0 / 5')
  await page.keyboard.down('w')
  try {
    await expect(page.getByLabel('Stars collected')).toHaveText('1 / 5')
  } finally {
    await page.keyboard.up('w')
  }
  await page.keyboard.press('Space')
  await page.keyboard.press('f')
  await page.screenshot({ path: 'test-results/play.png' })
  const pinned = await link(page)
  expect(pinned).toContain('?at=')
  await page.keyboard.press('Escape')
  await ready(page, pinned)
  await expect(page.getByRole('status')).toContainText('Landing point set')
  await button(page, 'Saffron').click()
  await button(page, 'Land').click()
  await button(page, 'Build here').click()
  await page.getByRole('button', { name: /Spring mushroom/ }).click()
  await expect(page.getByRole('status')).toContainText('Saved a new snapshot')
  await page.keyboard.press('Escape')
  const url = await link(page)
  await ready(page, url)
  await button(page, 'Land').click()
  await page.keyboard.press('b')
  await expect(page.getByRole('button', { name: /Undo last object/ })).toBeVisible()
  await page.getByRole('button', { name: /Undo last object/ }).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  expect(errors).toEqual([])
})
test('prompt edits preview, survive reload and create a tamper-evident snapshot', async ({ page }) => {
  await ready(page)
  await button(page, 'Remix').click()
  await page
    .getByLabel('Describe a change')
    .fill('A snowy planet with 3 moons, a lighthouse and low gravity. Name it North.')
  await button(page, 'Apply offline').click()
  await expect(page.getByLabel('World name')).toHaveValue('North')
  await expect(page.locator('canvas')).toHaveAttribute('data-biome', 'frost')
  await page.screenshot({ path: 'test-results/editor.png' })
  await button(page, 'Save world').click()
  await expect(page.locator('h1')).toHaveText('North')
  await page.reload()
  await expect(page.locator('h1')).toHaveText('North')
  await button(page, 'My worlds').click()
  await page.getByRole('button', { name: /^North/ }).click()
  const url = await link(page)
  await ready(page, url)
  await expect(page.locator('h1')).toHaveText('North')
  await button(page, 'Remix').click()
  await expect(page.getByRole('slider', { name: /moons/i })).toHaveValue('3')
  await button(page, 'Close').click()
  await page.goto(url.slice(0, -5))
  await expect(page.getByRole('status')).toContainText('Could not verify')
  await expect(page.locator('h1')).toHaveText('Mossfall')
})
test('opt-in model input changes only allowed properties', async ({ page }) => {
  await page.route('https://models.invalid/v1/chat/completions', async (route) => {
    expect(route.request().postDataJSON().model).toBe('model')
    await route.fulfill({
      json: { choices: [{ message: { content: JSON.stringify({ name: 'Comet', gravity: 3 }) } }] },
    })
  })
  await ready(page)
  await button(page, 'Remix').click()
  await button(page, 'Use a model').click()
  await page.getByLabel('API base').fill('https://models.invalid')
  await page.getByLabel('Model', { exact: true }).fill('model')
  await page.getByLabel('Describe a change').fill('Name it Comet at 3 gravity')
  await button(page, 'Apply with model').click()
  await expect(page.getByLabel('World name')).toHaveValue('Comet')
  await button(page, 'Save world').click()
  await expect(page.locator('h1')).toHaveText('Comet')
})
test('two separate browsers join the same Nostr relay and planet', async ({ browser, page }) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port
  server.on('connection', (client) =>
    client.on('message', (message) => {
      const [type, event] = JSON.parse(message.toString())
      if (type === 'EVENT')
        for (const ws of server.clients) ws.send(JSON.stringify(['EVENT', 'iris-worlds-v1', event]))
    }),
  )
  const other = await browser.newPage({ viewport: { width: 810, height: 640 } })
  try {
    await ready(page)
    await ready(other, await link(page))
    for (const p of [page, other]) {
      await button(p, 'Land').click()
      await button(p, 'Planet chat').click()
      await p.getByText('Connect a relay').click()
      await p.getByLabel('Relay URL').fill(address)
      await button(p, 'Connect').click()
      await expect(p.getByText('Public relay')).toBeVisible()
    }
    await expect(page.getByText('2 here')).toBeVisible()
    await page.getByLabel('Chat message').fill('Hello from the other side')
    await button(page, 'Send').click()
    await expect(other.locator('.log')).toContainText('Hello from the other side')
    await button(page, 'Close').click()
    await button(page, 'Orbit').click()
    await expect(other.getByText('1 here')).toBeVisible()
  } finally {
    await other.close()
    server.close()
    for (const c of server.clients) c.terminate()
  }
})
test('touch screen joystick, navigation and editor', async ({ browser, baseURL }) => {
  const page = await browser.newPage({
    baseURL,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
  })
  await ready(page)
  await page.screenshot({ path: 'test-results/mobile.png' })
  await button(page, 'Next planet').tap()
  await expect(page.locator('h1')).toHaveText('Saffron')
  await button(page, 'Remix').tap()
  await expect(button(page, 'Save world')).toBeInViewport()
  await button(page, 'Close').tap()
  await button(page, 'Land').tap()
  await expect(button(page, 'Mute audio')).toBeInViewport()
  const b = (await button(page, 'Move').boundingBox())!
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: b.x + b.width / 2, y: b.y + 10 }],
  })
  await expect(page.getByLabel('Stars collected')).toHaveText('1 / 5')
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await button(page, 'Toss').tap()
  await button(page, 'Jump').tap()
  await button(page, 'Orbit').tap()
  await expect(button(page, 'Land')).toBeVisible()
  await page.close()
})

test('fly out into the forest, share a spot, visit a town and resize a planet', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await ready(page)
  await button(page, 'Land').click()
  const departure = await link(page)
  await button(page, 'Fly').click()
  await page.keyboard.down('w')
  try {
    await expect(button(page, 'Travel')).toHaveText('Wilderness')
  } finally {
    await page.keyboard.up('w')
  }
  await button(page, 'Touch down').click()
  const arrival = await link(page)
  expect(arrival.split('?at=')[0]).toBe(departure.split('?at=')[0])
  expect(arrival).not.toBe(departure)
  await button(page, 'Travel').click()
  await button(page, 'Bell Bay').click()
  await expect(button(page, 'Travel')).toHaveText('Bell Bay')
  await button(page, 'Orbit').click()
  await button(page, 'Remix').click()
  await page.getByLabel('Describe a change').fill('Make it 8 km across')
  await button(page, 'Apply offline').click()
  await button(page, 'Save world').click()
  await expect(page.locator('.stats')).toContainText('8 km across')
  await button(page, 'Land').click()
  await expect(button(page, 'Travel')).toHaveText('Beacon Hill')
  expect(errors).toEqual([])
})

test('click to look, release to use menus, and stay on the planet after Escape', async ({ page }) => {
  await ready(page)
  const locked = () => page.evaluate(() => document.pointerLockElement === document.querySelector('canvas'))
  await page.mouse.click(590, 370)
  expect(await locked()).toBe(false)
  await button(page, 'Land').click()
  await page.mouse.click(590, 370)
  await expect.poll(locked).toBe(true)
  await expect(page.locator('.keys')).toContainText('Release')
  await expect(page.locator('canvas')).toHaveAttribute('data-view', 'surface')
  // The surface origin is directly under the player. Looking up lowers
  // the chase camera, bringing the rendered eye closer to that origin.
  const eyeDistance = () =>
    page.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
      const gl = canvas.getContext('webgl2')!
      const shader = gl.getParameter(gl.CURRENT_PROGRAM)
      return Math.hypot(...gl.getUniform(shader, gl.getUniformLocation(shader, 'eye')!))
    })
  const start = await eyeDistance()
  await page.mouse.move(590, 330, { steps: 2 })
  await expect.poll(eyeDistance, { timeout: 2500 }).toBeLessThan(start - 0.1)
  await page.mouse.move(590, 410, { steps: 2 })
  await expect.poll(eyeDistance).toBeGreaterThan(start + 0.1)
  await page.mouse.move(590, 370)
  // Turn away from the first star without holding any mouse button.
  await page.mouse.move(890, 370, { steps: 3 })
  await expect(page.locator('.aim')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect.poll(locked).toBe(false)
  await expect(page.getByRole('dialog')).toBeVisible()
  await button(page, 'Close').click()
  await page.mouse.click(590, 370)
  await expect.poll(locked).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(locked).toBe(false)
  await expect(page.locator('.keys')).toContainText('Click')
  await expect(button(page, 'Orbit')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(button(page, 'Land')).toBeVisible()
})

test('sound starts on landing, remembers mute and stays muted when playing objects', async ({ page }) => {
  await page.addInitScript(() => {
    window.AudioContext = class extends AudioContext {
      constructor(options?: AudioContextOptions) {
        super(options)
        const report = () => (document.body.dataset.audio = this.state)
        this.addEventListener('statechange', report)
        report()
      }
    }
  })
  const audio = () => page.locator('body').getAttribute('data-audio')
  await ready(page)
  expect(await audio()).toBeNull()
  await button(page, 'Land').click()
  await expect.poll(audio, { timeout: 2500 }).toBe('running')
  await button(page, 'Mute audio').click()
  await expect.poll(audio).toBe('suspended')
  await button(page, 'Build here').click()
  await page.getByRole('button', { name: /^Piano/ }).click()
  await button(page, 'Play C 1').click()
  await expect(button(page, 'Enable audio')).toBeVisible()
  expect(await audio()).toBe('suspended')
  await page.reload()
  await expect(button(page, 'Enable audio')).toBeVisible()
  await expect(button(page, 'Play C 1')).toBeVisible()
  expect(await audio()).toBeNull()
  await button(page, 'Play C 1').click()
  expect(await audio()).toBeNull()
  await button(page, 'Enable audio').click()
  await expect.poll(audio).toBe('running')
  await page.reload()
  await expect(button(page, 'Mute audio')).toBeVisible()
  expect(await audio()).toBeNull()
  await button(page, 'Play C 1').click()
  await expect.poll(audio).toBe('running')
  await button(page, 'Orbit').click()
  await page.reload()
  expect(await audio()).toBeNull()
  await button(page, 'Land').click()
  await expect.poll(audio).toBe('running')
})

test('a shared gramophone runs its formula in the audio worklet only after play', async ({ page }) => {
  // Observe the actual worklet output independently of the background layers.
  await page.addInitScript(() => {
    window.AudioWorkletNode = class extends AudioWorkletNode {
      constructor(...args: ConstructorParameters<typeof AudioWorkletNode>) {
        super(...args)
        const analyser = this.context.createAnalyser()
        this.connect(analyser)
        const data = new Float32Array(analyser.fftSize)
        const body = document.body
        body.dataset.voices = String(Number(body.dataset.voices || 0) + 1)
        body.dataset.peak = '0'
        const poll = () => {
          analyser.getFloatTimeDomainData(data)
          const peak = Math.max(...data)
          // Wait through the click-prevention fade before checking the limiter.
          if (peak >= 1) body.dataset.peak = String(peak)
          else requestAnimationFrame(poll)
        }
        requestAnimationFrame(poll)
      }
    }
  })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await ready(page)
  await button(page, 'Land').click()
  await button(page, 'Build here').click()
  await page.getByLabel('Object sound').selectOption('synth')
  await page.getByLabel('Sound formula').fill('sin(')
  await button(page, 'Preview sound').click()
  await expect(page.getByRole('status')).toContainText('Expected')
  await page.getByLabel('Sound formula').fill('sin(t*2*pi*330)*1.5')
  const audible = async () =>
    expect.poll(() => page.evaluate(() => Number(document.body.dataset.peak))).toBe(1)
  await button(page, 'Preview sound').click()
  await audible()
  await button(page, 'Stop preview').click()
  await page.getByRole('button', { name: /^Gramophone/ }).click()
  await expect(button(page, 'Use Gramophone')).toBeVisible()
  const url = await link(page)
  // Open the link in a fresh document. A fragment-only visit keeps the preview context alive.
  await page.goto('about:blank')
  await ready(page, url)
  await button(page, 'Land').click()
  await expect(button(page, 'Use Gramophone')).toBeVisible()
  expect(await page.locator('body').getAttribute('data-voices')).toBeNull()
  await page.keyboard.press('e')
  await expect(button(page, 'Stop record')).toBeVisible()
  await audible()
  await button(page, 'Stop record').click()
  await expect(button(page, 'Use Gramophone')).toBeVisible()
  await button(page, 'Mute audio').click()
  expect(errors).toEqual([])
})

test('place and use a piano, a dog, and an animated hammer', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await ready(page)
  await button(page, 'Land').click()
  await expect(page.locator('canvas')).toHaveAttribute('data-view', 'surface')
  for (const [kind, action] of [
    ['Piano', 'Play C 1'],
    ['Dog', 'Use Dog'],
    ['Hammer', 'Use Hammer'],
  ]) {
    await button(page, 'Build here').click()
    await page.getByRole('button', { name: new RegExp('^' + kind) }).click()
    await button(page, action).click()
    await page.screenshot({ path: 'test-results/' + kind + '.png' })
    await button(page, 'Build here').click()
    await page.getByRole('button', { name: /Undo last object/ }).click()
    await expect(button(page, action)).not.toBeVisible()
  }
  expect(errors).toEqual([])
})

test('the Beacon Hill windmill sweeps a stationary visitor aside', async ({ page }) => {
  await ready(page)
  const mossfall = await link(page)
  // Just in front of the mill door, under the lowest part of the sails.
  await page.goto(mossfall + '?at=27.5640,7.4069')
  await expect(page.getByRole('status')).toContainText('Landing point set')
  await button(page, 'Land').click()
  await expect(page.locator('canvas')).toHaveAttribute('data-view', 'surface')
  const readSpot = () =>
    page.evaluate(() => {
      const raw = sessionStorage.getItem('iris-worlds.location.v1')
      if (!raw) return null
      const saved = JSON.parse(raw) as { landed?: boolean; spot?: number[]; world?: { radius?: number } }
      return saved.landed && saved.spot && saved.world?.radius
        ? { spot: saved.spot, radius: saved.world.radius }
        : null
    })
  let spawn: { spot: number[]; radius: number } | null = null
  await expect
    .poll(async () => {
      spawn = await readSpot()
      return !!spawn
    })
    .toBe(true)
  await page.screenshot({ path: 'test-results/mill.png' })
  await expect
    .poll(
      async () => {
        const cur = await readSpot()
        if (!cur || !spawn) return 0
        return cur.radius * Math.hypot(...cur.spot.map((x, i) => x - spawn!.spot[i]))
      },
      { timeout: 14000 },
    )
    .toBeGreaterThan(0.6)
})

test('use, pick up and drop a custom instrument on another planet without sharing the inventory', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))
  await ready(page)
  await button(page, 'Land').click()
  await page.keyboard.press('b')
  await page.getByLabel('Object sound').selectOption('synth')
  await page.getByLabel('Sound formula').fill('sin(1357*t)')
  await page.getByRole('button', { name: /^Piano/ }).click()
  await button(page, 'Use Piano').click()
  await page.keyboard.press('r')
  await expect(button(page, 'Pick up')).not.toBeVisible()
  await expect(button(page, 'Inventory')).toContainText('3')
  const empty = await link(page)
  await page.reload()
  await expect(button(page, 'Inventory')).toContainText('3')
  await button(page, 'Orbit').click()
  await button(page, 'Saffron').click()
  await button(page, 'Land').click()
  await page.keyboard.press('i')
  await expect(page.getByRole('dialog')).toContainText('Custom synth')
  await button(page, 'Drop Piano').click()
  await button(page, 'Play C 1').click()
  await expect(button(page, 'Inventory')).toContainText('2')
  await button(page, 'Inventory').click()
  await button(page, 'Drop Hammer').click()
  await expect(page.getByRole('status')).toContainText('Too close')
  await expect(button(page, 'Drop Hammer')).toBeVisible()
  await button(page, 'Close').click()
  const full = await link(page)
  // Both key presses can arrive before the game advances one simulation step.
  await page.evaluate(() => {
    for (const code of ['KeyR', 'KeyQ']) {
      window.dispatchEvent(new KeyboardEvent('keydown', { code }))
      window.dispatchEvent(new KeyboardEvent('keyup', { code }))
    }
  })
  await expect(button(page, 'Use Piano')).toBeVisible()
  await expect(button(page, 'Inventory')).toContainText('2')
  const fresh = await page.context().browser()!.newPage()
  try {
    await ready(fresh, empty)
    await button(fresh, 'Land').click()
    await expect(fresh.locator('canvas')).toHaveAttribute('data-view', 'surface')
    await expect(button(fresh, 'Pick up')).not.toBeVisible()
    await expect(button(fresh, 'Inventory')).toContainText('2')
    await ready(fresh, full)
    await button(fresh, 'Land').click()
    await button(fresh, 'Pick up').click()
    await button(fresh, 'Inventory').click()
    await expect(fresh.getByRole('dialog')).toContainText('Custom synth')
  } finally {
    await fresh.close()
  }
  expect(errors).toEqual([])
})

test('touch inventory and item actions work on a small phone', async ({ browser, baseURL }) => {
  const page = await browser.newPage({
    baseURL,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 360, height: 740 },
  })
  try {
    await ready(page)
    await button(page, 'Land').tap()
    await button(page, 'Inventory').tap()
    await page.screenshot({ path: 'test-results/backpack.png' })
    await button(page, 'Drop Glow lantern').tap()
    await button(page, 'Use Glow lantern').tap()
    await expect(button(page, 'Light lantern')).toBeInViewport()
    await expect(page.locator('canvas')).toHaveAttribute('data-view', 'surface')
    await page.screenshot({ path: 'test-results/unlit.png' })
    await button(page, 'Light lantern').tap()
    await button(page, 'Pick up').tap()
    await expect(button(page, 'Inventory')).toContainText('2')
    await button(page, 'Build here').tap()
    await page.getByRole('button', { name: /^Piano/ }).tap()
    await button(page, 'Play D 2').tap()
    await expect(button(page, 'Pick up')).toBeInViewport()
    await page.screenshot({ path: 'test-results/piano-phone.png' })
    await button(page, 'Pick up').tap()
    await expect(button(page, 'Inventory')).toContainText('3')
  } finally {
    await page.close()
  }
})

test('rolling the planet in orbit coasts with inertia on desktop and touch', async ({ browser, baseURL, page }) => {
  const angles = (target: Page) =>
    target.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
      const gl = canvas.getContext('webgl2')!
      const shader = gl.getParameter(gl.CURRENT_PROGRAM)
      const eye = Array.from(gl.getUniform(shader, gl.getUniformLocation(shader, 'eye')!) as Float32Array)
      const r = Math.hypot(...eye)
      return { yaw: Math.atan2(eye[0], eye[2]), pitch: Math.asin(Math.max(-1, Math.min(1, eye[1] / r))) }
    })
  const angleDelta = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from))

  await ready(page)
  await expect(page.locator('canvas')).toHaveAttribute('data-view', 'orbit')
  await page.mouse.move(620, 340)
  await page.mouse.down()
  await page.mouse.move(780, 410, { steps: 6 })
  await page.mouse.up()
  const atRelease = await angles(page)
  await expect
    .poll(async () => angleDelta(atRelease.yaw, (await angles(page)).yaw), { timeout: 2500 })
    .toBeLessThan(-0.15)
  const afterCoast = await angles(page)
  expect(afterCoast.pitch).toBeGreaterThan(atRelease.pitch + 0.04)

  // Clicking the coasting globe catches and stops the roll immediately.
  await page.mouse.click(640, 360)
  await page.evaluate(() => new Promise<void>((ok) => requestAnimationFrame(() => ok())))
  const caught = await angles(page)
  await page.waitForTimeout(140)
  const settled = await angles(page)
  expect(Math.abs(angleDelta(caught.yaw, settled.yaw))).toBeLessThan(0.002)
  expect(Math.abs(caught.pitch - settled.pitch)).toBeLessThan(0.002)

  // Touch flicks coast with inertia on mobile as well.
  const mobile = await browser.newPage({
    baseURL,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
  })
  try {
    await ready(mobile)
    const cdp = await mobile.context().newCDPSession(mobile)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: 110, y: 260 }],
    })
    for (let i = 1; i <= 5; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: 110 + i * 32, y: 260 + i * 10 }],
      })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    const touchRelease = await angles(mobile)
    await expect
      .poll(async () => angleDelta(touchRelease.yaw, (await angles(mobile)).yaw), { timeout: 2500 })
      .toBeLessThan(-0.15)
    // Tapping the coasting planet on touch catches and stops it too.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y: 260 }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await mobile.evaluate(() => new Promise<void>((ok) => requestAnimationFrame(() => ok())))
    const touchCaught = await angles(mobile)
    await mobile.waitForTimeout(140)
    const touchSettled = await angles(mobile)
    expect(Math.abs(angleDelta(touchCaught.yaw, touchSettled.yaw))).toBeLessThan(0.002)
  } finally {
    await mobile.close()
  }
})

test('location, flight, objects and orbit view persist across reloads on desktop and touch', async ({
  browser,
  baseURL,
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const orbitAngles = (target: Page) =>
    target.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
      const gl = canvas.getContext('webgl2')!
      const shader = gl.getParameter(gl.CURRENT_PROGRAM)
      const eye = Array.from(gl.getUniform(shader, gl.getUniformLocation(shader, 'eye')!) as Float32Array)
      const r = Math.hypot(...eye)
      return { yaw: Math.atan2(eye[0], eye[2]), pitch: Math.asin(Math.max(-1, Math.min(1, eye[1] / r))) }
    })

  // Orbit planet selection and manual rotation survive reload.
  await ready(page)
  await button(page, 'Saffron').click()
  await expect(page.locator('h1')).toHaveText('Saffron')
  await page.mouse.move(620, 340)
  await page.mouse.down()
  await page.mouse.move(740, 400, { steps: 5 })
  await page.mouse.up()
  await page.mouse.click(640, 360)
  await page.evaluate(() => new Promise<void>((ok) => requestAnimationFrame(() => ok())))
  const rolled = await orbitAngles(page)
  await page.reload()
  await expect(page.locator('main[data-ready=true]')).toBeVisible()
  await expect(page.locator('h1')).toHaveText('Saffron')
  await expect(page.locator('canvas')).toHaveAttribute('data-view', 'orbit')
  await page.evaluate(() => new Promise<void>((ok) => requestAnimationFrame(() => ok())))
  const afterOrbitReload = await orbitAngles(page)
  expect(Math.abs(afterOrbitReload.yaw - rolled.yaw)).toBeLessThan(0.02)
  expect(Math.abs(afterOrbitReload.pitch - rolled.pitch)).toBeLessThan(0.02)

  // Surface town, moved position, dropped object and look direction survive reload.
  await button(page, 'Land').click()
  await button(page, 'Travel').click()
  await button(page, 'Bell Bay').click()
  await expect(button(page, 'Travel')).toHaveText('Bell Bay')
  await page.keyboard.down('w')
  await page.waitForTimeout(350)
  await page.keyboard.up('w')
  await button(page, 'Inventory').click()
  await button(page, 'Drop Glow lantern').click()
  await expect(button(page, 'Use Glow lantern')).toBeVisible()
  const surfaceLink = await link(page)
  await page.reload()
  await expect(page.locator('main[data-ready=true]')).toBeVisible()
  await expect(page.locator('canvas')).toHaveAttribute('data-view', 'surface')
  await expect(button(page, 'Travel')).toHaveText('Bell Bay')
  await expect(button(page, 'Use Glow lantern')).toBeVisible()
  await page.screenshot({ path: 'test-results/reload-surface.png' })
  expect(await link(page)).toBe(surfaceLink)
  // Standing still on the surface must not keep writing location storage.
  const idleWrites = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let count = 0
        const orig = Storage.prototype.setItem
        Storage.prototype.setItem = function (key, value) {
          if (key === 'iris-worlds.location.v1') count++
          return orig.call(this, key, value)
        }
        setTimeout(() => {
          Storage.prototype.setItem = orig
          resolve(count)
        }, 650)
      }),
  )
  expect(idleWrites).toBe(0)

  // Flight state and wilderness position survive reload.
  await button(page, 'Fly').click()
  await expect(button(page, 'Touch down')).toBeVisible()
  await page.keyboard.down('w')
  try {
    await expect(button(page, 'Travel')).toHaveText('Wilderness')
  } finally {
    await page.keyboard.up('w')
  }
  const flightLink = await link(page)
  await page.reload()
  await expect(page.locator('main[data-ready=true]')).toBeVisible()
  await expect(page.locator('canvas')).toHaveAttribute('data-view', 'surface')
  await expect(button(page, 'Touch down')).toBeVisible()
  await expect(button(page, 'Travel')).toHaveText('Wilderness')
  expect(await link(page)).toBe(flightLink)

  // A shared link opens fresh in a new tab, then preserves where that tab moves across reload.
  const visitor = await browser.newPage({ baseURL, viewport: { width: 1280, height: 720 } })
  try {
    await ready(visitor, surfaceLink)
    await expect(visitor.getByRole('status')).toContainText('Landing point set')
    await expect(button(visitor, 'Land')).toBeVisible()
    await button(visitor, 'Land').click()
    await button(visitor, 'Fly').click()
    await visitor.keyboard.down('w')
    try {
      await expect(button(visitor, 'Travel')).toHaveText('Wilderness')
    } finally {
      await visitor.keyboard.up('w')
    }
    const movedLink = await link(visitor)
    expect(movedLink).not.toBe(surfaceLink)
    await visitor.reload()
    await expect(visitor.locator('main[data-ready=true]')).toBeVisible()
    await expect(visitor.locator('canvas')).toHaveAttribute('data-view', 'surface')
    await expect(button(visitor, 'Touch down')).toBeVisible()
    await expect(button(visitor, 'Travel')).toHaveText('Wilderness')
    expect(await link(visitor)).toBe(movedLink)
  } finally {
    await visitor.close()
  }

  // Touch navigation and landed spot persist across reload on mobile.
  const mobile = await browser.newPage({
    baseURL,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
  })
  try {
    await ready(mobile)
    await button(mobile, 'Next planet').tap()
    await expect(mobile.locator('h1')).toHaveText('Saffron')
    await button(mobile, 'Land').tap()
    const b = (await button(mobile, 'Move').boundingBox())!
    const cdp = await mobile.context().newCDPSession(mobile)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: b.x + b.width / 2, y: b.y + 10 }],
    })
    await expect(mobile.getByLabel('Stars collected')).toHaveText('1 / 5')
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    // Keep the game paused through reload. Closing the dialog lets the avatar
    // coast after joystick release, changing the position we just captured.
    const mobileLink = await openShareLink(mobile)
    await mobile.reload()
    await expect(mobile.locator('main[data-ready=true]')).toBeVisible()
    await expect(mobile.locator('canvas')).toHaveAttribute('data-view', 'surface')
    expect(await link(mobile)).toBe(mobileLink)
  } finally {
    await mobile.close()
  }

  expect(errors).toEqual([])
})
