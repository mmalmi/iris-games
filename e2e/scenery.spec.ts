import { test, expect } from '@playwright/test'

test('all starter landscapes render with finite geometry and release old vertex buffers', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    const gl = WebGL2RenderingContext.prototype
    const allocate = gl.bufferData,
      free = gl.deleteBuffer
    const sizes = new WeakMap<WebGLBuffer, number>()
    let bytes = 0
    gl.bufferData = new Proxy(allocate, {
      apply(target, context: WebGL2RenderingContext, args) {
        const [type, data] = args
        if (type === context.ARRAY_BUFFER && (data instanceof Float32Array || typeof data === 'number')) {
          if (typeof data !== 'number' && !data.every(Number.isFinite)) throw Error('Invalid vertex buffer')
          const buffer = context.getParameter(context.ARRAY_BUFFER_BINDING)
          const size = typeof data === 'number' ? data : data.byteLength
          bytes += size - (sizes.get(buffer) ?? 0)
          sizes.set(buffer, size)
          document.body.dataset.geometry = String(bytes)
        }
        return Reflect.apply(target, context, args)
      },
    })
    gl.bufferSubData = new Proxy(gl.bufferSubData, {
      apply(target, context: WebGL2RenderingContext, args) {
        const [type, , data] = args
        if (type === context.ARRAY_BUFFER && data instanceof Float32Array && !data.every(Number.isFinite))
          throw Error('Invalid character mesh')
        return Reflect.apply(target, context, args)
      },
    })
    gl.deleteBuffer = function (buffer) {
      if (buffer) {
        bytes -= sizes.get(buffer) ?? 0
        sizes.delete(buffer)
        document.body.dataset.geometry = String(bytes)
      }
      free.call(this, buffer)
    }
  })
  const visit = async (name: string) => {
    const press = (name: string) => page.getByRole('button', { name, exact: true }).click()
    await press(name)
    await press('Land')
    await page.waitForSelector('canvas[data-view=surface]')
    const bytes = Number(await page.locator('body').getAttribute('data-geometry'))
    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThan(48 * 1024 * 1024)
    expect(
      await page.locator('canvas').evaluate((c: HTMLCanvasElement) => c.getContext('webgl2')!.getError()),
    ).toBe(0)
    await press('Orbit')
    return bytes
  }
  await page.goto('/')
  const start = await visit('Mossfall')
  for (const name of ['Saffron', 'Frostveil', 'Amethyst', 'Cinder', 'Driftwater']) await visit(name)
  expect(await visit('Mossfall')).toBe(start)
  expect(errors).toEqual([])
})
