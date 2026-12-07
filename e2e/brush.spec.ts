// "Select area" on the scatterplot: the mode must survive the chart redrawing after each selection, so a second
// drag works too, and the paired table follows each selection.
import { test, expect, type Page } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launch } from './helpers'

/** Drag between two points given as fractions of the chart; both must lie inside the plot grid. */
async function drag(page: Page, from: [number, number], to: [number, number]) {
  await page.locator('.chart-host').first().scrollIntoViewIfNeeded()
  const box = (await page.locator('.chart-host').first().boundingBox())!
  const at = (f: [number, number]) => [box.x + box.width * f[0], box.y + box.height * f[1]] as const
  const [x0, y0] = at(from)
  const [x1, y1] = at(to)
  await page.mouse.move(x0, y0, { steps: 3 })
  await page.mouse.down()
  await page.mouse.move((x0 + x1) / 2, (y0 + y1) / 2, { steps: 10 })
  await page.mouse.move(x1, y1, { steps: 10 })
  await page.mouse.up()
}

test('select area keeps working after the first drag', async () => {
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
  const highlighted = page.getByText(/\d+ highlighted/)

  // First drag: most of the plot.
  await drag(page, [0.14, 0.2], [0.95, 0.85])
  await expect(highlighted).toBeVisible()
  const first = await table.count()
  expect(first).toBeGreaterThan(0)

  // Second drag, after the chart has redrawn with the highlight: still selecting, and the table follows it.
  await expect(selectArea).toHaveAttribute('aria-pressed', 'true')
  await drag(page, [0.14, 0.2], [0.3, 0.85])
  await expect.poll(async () => (await table.count()) !== first || !(await highlighted.isVisible())).toBe(true)

  // Turning the mode off clears the highlight.
  await selectArea.click()
  await expect(selectArea).toHaveAttribute('aria-pressed', 'false')
  await expect(highlighted).toHaveCount(0)
  await app.close()
})
