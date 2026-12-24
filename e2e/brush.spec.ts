// "Select area" on the scatterplot: the mode must survive the chart redrawing after each selection, so a second
// drag works too, and the paired table follows each selection.
import { test, expect, type Page } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launch } from './helpers'

/** Drag between two points given as fractions of the chart; both must lie inside the plot grid. `pause` holds the pointer still near the start and halfway, as a careful person does. */
async function drag(page: Page, from: [number, number], to: [number, number], pause = 0) {
  await page.locator('.chart-host').first().scrollIntoViewIfNeeded()
  const box = (await page.locator('.chart-host').first().boundingBox())!
  const at = (f: [number, number]) => [box.x + box.width * f[0], box.y + box.height * f[1]] as const
  const [x0, y0] = at(from)
  const [x1, y1] = at(to)
  await page.mouse.move(x0, y0, { steps: 3 })
  await page.mouse.down()
  await page.mouse.move(x0 + (x1 - x0) * 0.03, y0 + (y1 - y0) * 0.03, { steps: 4 })
  if (pause) await page.waitForTimeout(pause)
  await page.mouse.move((x0 + x1) / 2, (y0 + y1) / 2, { steps: 10 })
  if (pause) await page.waitForTimeout(pause)
  await page.mouse.move(x1, y1, { steps: 10 })
  await page.mouse.up()
}

test('select area keeps working after the first drag', async () => {
  test.setTimeout(240_000) // many drags with pauses; about 10 s alone, minutes on a very busy computer
  const { app, page } = await launch(mkdtempSync(join(tmpdir(), 'bari-brush-')))
  await page.getByText('Open synthetic demo').click()
  await page.getByText('Outstanding metadata tasks').waitFor({ timeout: 20000 })
  await page.getByRole('button', { name: 'Explore data' }).first().click()
  await page.getByRole('button', { name: 'Two measures' }).click()
  await page.locator('.chart-host').first().waitFor()

  const selectArea = page.getByRole('button', { name: 'Select area' })
  await selectArea.click()
  await expect(selectArea).toHaveAttribute('aria-pressed', 'true')
  // Let the mode switch (and the redraw it causes) settle before dragging.
  await page.waitForTimeout(400)
  const table = page.getByTestId('paired-table').locator('tbody tr:not([aria-hidden])')
  const chip = page.getByTestId('highlight-chip')
  // Read in one go: the chip can go away between two calls. 0 = nothing highlighted.
  const chipCount = () => page.evaluate(() => Number(/(\d+) points? highlighted/.exec(document.querySelector('[data-testid="highlight-chip"]')?.textContent ?? '')?.[1] ?? 0))
  const allPairs = await table.count()

  // First drag: most of the plot. The chip and the paired table agree on the count.
  await drag(page, [0.14, 0.2], [0.95, 0.85])
  await expect(chip).toBeVisible()
  const first = await chipCount()
  expect(first).toBeGreaterThan(0)
  await expect(table).toHaveCount(first)

  // Second drag, after the chart has redrawn with the highlight: still selecting, and the table follows it exactly.
  // It starts inside the first area, so it moves that area to the right and down.
  await expect(selectArea).toHaveAttribute('aria-pressed', 'true')
  await drag(page, [0.3, 0.3], [0.8, 0.8])
  await expect.poll(chipCount).toBeLessThan(first)
  await expect.poll(async () => (await table.count()) === ((await chipCount()) || allPairs)).toBe(true)

  // Clear in the chip drops the highlight; the table shows every pair again.
  await drag(page, [0.14, 0.2], [0.95, 0.85])
  await expect(chip).toBeVisible()
  await page.getByTestId('highlight-clear').click()
  await expect(chip).toHaveCount(0)
  await expect(table).toHaveCount(allPairs)

  // Holding still partway must not end the drag: the whole rectangle is selected when the button is released.
  // The part selected during the pause is never shown.
  await page.evaluate(() => {
    const seen: string[] = ((window as any).seen = [])
    new MutationObserver(() => {
      const n = /(\d+) points? highlighted/.exec(document.querySelector('[data-testid="highlight-chip"]')?.textContent ?? '')?.[1]
      if (n && seen.at(-1) !== n) seen.push(n)
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  await drag(page, [0.14, 0.2], [0.95, 0.85], 400)
  await expect(chip).toBeVisible()
  await expect.poll(chipCount).toBe(first)
  await page.waitForTimeout(400)
  expect(await page.evaluate(() => (window as any).seen)).toEqual([String(first)])
  await page.getByTestId('highlight-clear').click()
  await expect(chip).toHaveCount(0)

  // The button is released a little beyond the last movement the chart was told about: the points are those inside the
  // rectangle as released.
  const box = (await page.locator('.chart-host').first().boundingBox())!
  const at = (fx: number, fy: number) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy })
  const mouse = await page.context().newCDPSession(page)
  const send = (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', p: { x: number; y: number }) =>
    mouse.send('Input.dispatchMouseEvent', { type, ...p, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: type === 'mouseMoved' ? 0 : 1 })
  await page.mouse.move(at(0.14, 0.2).x, at(0.14, 0.2).y)
  await send('mousePressed', at(0.14, 0.2))
  for (const f of [0.1, 0.2, 0.3, 0.4]) await send('mouseMoved', at(0.14 + 0.81 * f, 0.2 + 0.65 * f))
  await send('mouseReleased', at(0.95, 0.85))
  await expect.poll(chipCount).toBe(first)
  await page.getByTestId('highlight-clear').click()
  await expect(chip).toHaveCount(0)

  // A drawn area belongs to its axes: changing the compare measure drops it and its highlight, and the redraw does not
  // re-apply the old rectangle to the new axes.
  await drag(page, [0.14, 0.2], [0.95, 0.85])
  await expect(chip).toBeVisible()
  await page.getByTestId('compare-picker').click()
  await page.getByLabel('Search measures').fill('BDI')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('compare-picker')).toContainText('BDI')
  await expect(chip).toHaveCount(0)
  await page.waitForTimeout(600)
  await expect(chip).toHaveCount(0)
  // Hovering a table row redraws the chart (the row is enlarged); a stale area would be restored and re-select points.
  await table.first().hover()
  await page.waitForTimeout(500)
  await expect(chip).toHaveCount(0)
  await page.mouse.move(0, 0)

  // The same after a cohort filter changes the selection.
  await drag(page, [0.14, 0.2], [0.95, 0.85])
  await expect(chip).toBeVisible()
  await page.getByTestId('add-filter').click()
  await page.getByLabel('Search measures').fill('PHQ')
  await page.keyboard.press('Enter')
  await page.getByLabel('Minimum').fill('0')
  await page.getByRole('button', { name: 'Apply' }).click()
  await expect(chip).toHaveCount(0)
  await page.waitForTimeout(600)
  await expect(chip).toHaveCount(0)

  // Turning the mode off clears the highlight.
  await drag(page, [0.14, 0.2], [0.95, 0.85])
  await expect(chip).toBeVisible()
  await selectArea.click()
  await expect(selectArea).toHaveAttribute('aria-pressed', 'false')
  await expect(chip).toHaveCount(0)
  await app.close()
})
