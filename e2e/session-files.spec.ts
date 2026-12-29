import { randomBytes } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { HashTree, MemoryStore, toHex } from '@hashtree/core'
import { buildPublishedWasmGame } from '../tests/wasm-fixture'
import { buildIoTestWasm } from './fixtures/ioTestGame'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed'
import { createInMemoryRelay, wireGameContext } from './fixtures/multiplayerContext'

const canvas = (page: Page) => page.locator('canvas[data-sandbox]')

// 'host' has one host and two guests, who reach each other through the host. The others are shared worlds.
for (const netMode of ['host', 'mesh', 'elected'] as const) {
  test(`players (${netMode}) get a shared file from each other while every server is offline`, async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(90_000)
    // Two blocks, as in a real song. Its address follows from its bytes, so the test game can know it in advance.
    const song = randomBytes(2_500_000)
    const offset = 2_300_000
    const { cid } = await new HashTree({ store: new MemoryStore(), compress: true }).putFile(song)
    const game = await buildPublishedWasmGame({
      name: `jukebox-${netMode}`,
      title: 'Jukebox',
      multiplayer: true,
      netMode,
      wasm: buildIoTestWasm({ hash: cid.hash, key: cid.key!, offset, expected: song.subarray(offset, offset + 64) }),
    })
    const seed = await startLocalFipsWebSocketSeed()
    const relay = createInMemoryRelay([game.listingEvent])
    const contexts = await Promise.all(
      Array.from({ length: netMode === 'host' ? 3 : 2 }, () => browser.newContext()),
    )
    let offline = false
    let refused = 0
    let askedServers = 0
    try {
      const pages = await Promise.all(
        contexts.map(async (ctx) => {
          await ctx.route(/^https:/, (r) => r.abort('namenotresolved'))
          await wireGameContext(ctx, game, seed.url, relay)
          await ctx.route(/^https:/, (r) => {
            const url = new URL(r.request().url())
            if (url.pathname === '/upload') {
              refused++
              return r.abort('namenotresolved')
            }
            if (url.pathname.includes(toHex(cid.hash))) askedServers++
            return offline ? r.abort('namenotresolved') : r.fallback()
          })
          return ctx.newPage()
        }),
      )
      const [host, ...guests] = pages as [Page, ...Page[]]

      await host.goto(baseURL + game.playPath)
      await expect(canvas(host)).toHaveAttribute('data-state', 'ready', { timeout: 20_000 })
      await host.keyboard.press('Shift+Tab')
      await host.getByRole('button', { name: 'Multiplayer', exact: true }).click()
      const dialog = host.getByRole('dialog', { name: 'Multiplayer' })
      if (netMode === 'host') {
        await dialog.getByRole('button', { name: 'Host online', exact: true }).click()
      } else {
        await dialog.getByRole('tab', { name: 'Shared world' }).click()
        await dialog.getByRole('button', { name: 'Create shared world', exact: true }).click()
      }
      const invite = dialog.getByLabel(netMode === 'host' ? 'Invite link' : 'Shared world link')
      await expect(invite).toHaveValue(/[&#?](join|world)=/, { timeout: 15_000 })
      const link = await invite.inputValue()
      await dialog.getByRole('button', { name: 'Close' }).click()
      await Promise.all(guests.map((page) => page.goto(link)))
      await expect(canvas(host)).toHaveAttribute('data-peers', String(guests.length), { timeout: 30_000 })
      for (const page of guests) await expect(canvas(page)).toHaveAttribute('data-peers', /[1-9]/, { timeout: 30_000 })
      offline = true

      // The upload fails, and this player shares the song with the game all the same.
      const giver = guests[0]!
      await giver.bringToFront()
      await giver.keyboard.press('u')
      const upload = giver.getByTestId('upload-file-dialog')
      await expect(upload).toBeVisible()
      await upload.locator('input[type=file]').setInputFiles({ name: 'song.mp3', mimeType: 'audio/mpeg', buffer: song })
      await expect(upload.getByRole('alert')).toHaveText(
        'Could not reach upload servers. Players can still get this file from you while you are in the game.',
        { timeout: 15_000 },
      )
      expect(refused).toBeGreaterThan(0)
      await upload.getByRole('button', { name: 'Share with this game' }).click()
      await expect(upload).toBeHidden()

      // The test game asks to store data once it has read the right bytes of the song.
      for (const page of [...guests.slice(1), host]) {
        await page.bringToFront()
        await expect(page.getByTestId('permission-prompt')).toBeHidden()
        await page.keyboard.press('r')
        await expect(page.getByTestId('permission-prompt')).toBeVisible({ timeout: 30_000 })
      }
      expect(askedServers).toBeGreaterThan(0)
    } finally {
      await Promise.all(contexts.map((c) => c.close()))
      await seed.close()
    }
  })
}
