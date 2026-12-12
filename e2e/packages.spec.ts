import { test, expect, type Page } from '@playwright/test'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  decodeTreeNode,
  HashTree,
  LinkType,
  MemoryStore,
  nhashDecode,
  nhashEncode,
  toHex,
} from '@hashtree/core'
import { compile, mockPhysics } from '../tests/mock-physics'

const featured = JSON.parse(readFileSync('dist/game.json', 'utf8')).nhash
const play = (page: Page) => page.getByRole('button', { name: 'Play', exact: true })
const score = (page: Page) => page.getByLabel('Game score')
const errors = (page: Page) => {
  const failures: string[] = []
  page.on('pageerror', (e) => failures.push(e.message))
  return failures
}

test('published game pins the room, starts only on Play and releases its worker on exit', async ({
  page,
  baseURL,
}) => {
  const failures = errors(page)
  const requests: string[] = []
  page.on('request', (req) => requests.push(req.url()))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/#game=' + featured)
  await expect(play(page)).toBeVisible()
  expect(page.workers()).toHaveLength(0)
  expect(requests.filter((url) => url.includes('/blocks/'))).toHaveLength(3)
  expect(requests.some((url) => url.endsWith('physics.wasm'))).toBeFalsy()
  await page.getByRole('button', { name: 'Share planet' }).click()
  await expect(page.getByLabel('Planet link')).toHaveValue(baseURL + '/#game=' + featured)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await play(page).click()
  await expect(score(page)).toHaveText('0 / 50')
  expect(page.workers()).toHaveLength(1)
  await page.keyboard.down('w')
  try {
    await expect(score(page)).toHaveText('10 / 50')
  } finally {
    await page.keyboard.up('w')
  }
  await page.keyboard.press('Space')
  await page.keyboard.press('f')
  await page.getByRole('button', { name: 'Orbit', exact: true }).click()
  await expect.poll(() => page.workers().length).toBe(0)
  await play(page).click()
  await expect(score(page)).toHaveText('0 / 50')
  expect(requests.filter((url) => !url.startsWith(baseURL + '/') && !url.startsWith('data:'))).toEqual([])
  expect(failures).toEqual([])
})

test('a local build plays without fetching its blocks and rejects altered files', async ({ page }) => {
  const folder = mkdtempSync(join(tmpdir(), 'worlds-test-'))
  try {
    const root = nhashDecode(featured).hash
    const node = decodeTreeNode(readFileSync('dist/blocks/' + toHex(root)))
    mkdirSync(join(folder, 'blocks'))
    copyFileSync('dist/game.json', join(folder, 'game.json'))
    const blocks = [root, ...node.links.map((file) => file.hash)].map((hash) => 'blocks/' + toHex(hash))
    for (const path of blocks) copyFileSync('dist/' + path, join(folder, path))
    const requests: string[] = []
    page.on('request', (req) => {
      if (blocks.some((path) => req.url().endsWith(path))) requests.push(req.url())
    })
    const select = async () => {
      await page.goto('/')
      await page.getByRole('button', { name: 'My worlds' }).click()
      await expect(page.locator('input[webkitdirectory]')).toBeHidden()
      await page.locator('input[webkitdirectory]').setInputFiles(folder)
      await expect(play(page)).toBeVisible()
      await expect(page.getByRole('button', { name: 'Share planet' })).toHaveCount(0)
      await play(page).click()
    }
    await select()
    await expect(score(page)).toHaveText('0 / 50')
    const rules = node.links.find((file) => file.name === 'rules.wasm')!
    writeFileSync(join(folder, 'blocks', toHex(rules.hash)), Buffer.alloc(rules.size))
    await select()
    await expect(page.getByRole('status')).toContainText('Could not start')
    expect(requests).toEqual([])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

// Serve only test-owned blocks. The client must independently enforce the
// policy even when a package never passed through the local creator tools.
async function fixture(page: Page, body: string, mode = 'ok') {
  const store = new MemoryStore(),
    tree = new HashTree({ store })
  const options = { unencrypted: true }
  const wasm = compile(`
    #[unsafe(no_mangle)] pub extern "C" fn reset(_: i32) {}
    #[unsafe(no_mangle)] pub extern "C" fn tick(step:i32,_:i32,_:i32,_:f64,_:f64,_:f64)->i32 {
       let _=step;
       ${body}
    }
  `)
  const files = [
    ['physics.wasm', mockPhysics()],
    ['rules.wasm', wasm],
    ['world.json', readFileSync('examples/star-run/world.json')],
    ['game.json', Buffer.from(JSON.stringify({ version: 1, objective: 'First to seven', goal: 7 }))],
  ] as const
  const entries = await Promise.all(
    files.map(async ([name, data]) => ({
      name,
      type: LinkType.File,
      ...(await tree.putFile(data, options)),
    })),
  )
  const { cid } = await tree.putDirectory(entries, options)
  for (const hash of store.keys()) {
    const data = Buffer.from((await store.get(hash))!)
    if (mode === 'corrupt' && toHex(hash) === toHex(entries[1].cid.hash)) data[data.length - 1] ^= 1
    await page.route('**/blocks/' + toHex(hash), (route) => route.fulfill({ body: data }))
  }
  await page.goto('/#game=' + nhashEncode(cid))
  await play(page).click()
}

test('a different physics and rules pair drives a custom objective', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await fixture(page, 'if step>6 { 7 } else { 0 }')
  await expect(score(page)).toHaveText('7 / 7')
  await page.getByRole('button', { name: 'Play again' }).click()
  await expect(score(page)).toHaveText('7 / 7')
})

test('corrupt module never starts a worker and a game link cannot select a server', async ({ page }) => {
  const failures = errors(page)
  const spawned: string[] = []
  page.on('worker', (worker) => spawned.push(worker.url()))
  await fixture(page, '0', 'corrupt')
  await expect(page.getByRole('status')).toContainText('Could not start')
  expect(spawned).toEqual([])
  const outside: string[] = []
  await page.route('https://invalid.example/**', (route) => {
    outside.push(route.request().url())
    return route.abort()
  })
  await page.goto('/#game=' + featured + '?source=https://invalid.example')
  await expect(page.getByRole('status')).toContainText('could not be verified')
  expect(outside).toEqual([])
  await page.getByRole('button', { name: 'Back to Worlds' }).click()
  await expect(page.getByRole('button', { name: 'Land', exact: true })).toBeVisible()
  expect(failures).toEqual([])
})

for (const [reason, body] of [
  ['blocking tick', 'loop { core::hint::spin_loop() }'],
  ['invalid score', '-1'],
]) {
  test('player remains responsive after ' + reason, async ({ page }) => {
    const failures = errors(page)
    await fixture(page, body)
    await expect(page.getByRole('status')).toContainText('Game stopped')
    await expect.poll(() => page.workers().length).toBe(0)
    await expect(play(page)).toBeEnabled()
    await page.getByRole('button', { name: 'Worlds', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Land', exact: true })).toBeVisible()
    expect(failures).toEqual([])
  })
}
