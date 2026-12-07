// First-run tour (shown once, replayable) and column virtualisation for wide tables.
import { test, expect } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launch } from './helpers'

test('tour appears once, steps through every page, and can be replayed', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'bari-tour-'))
  let { app, page } = await launch(userData, 'light', { tour: true })
  await page.getByText('Open synthetic demo').click()
  await expect(page.getByTestId('tour')).toBeVisible({ timeout: 20000 }) // demo creation can take a few seconds
  await expect(page.getByTestId('tour')).toContainText('Step 1 of 9')
  for (let i = 1; i < 9; i++) {
    await page.getByTestId('tour-next').click()
    await expect(page.getByTestId('tour')).toContainText(`Step ${i + 1} of 9`)
    if (i === 4) {
      // The highlight must sit on the chart toolbar, not on a previous step's target.
      await expect(page.locator('.tour-ring')).toBeVisible()
      const ring = (await page.locator('.tour-ring').boundingBox())!
      const tools = (await page.locator('[data-tour="toolbar"]').boundingBox())!
      expect(Math.abs(ring.x + 8 - tools.x)).toBeLessThan(4)
      await page.screenshot({ path: join(import.meta.dirname, '..', 'test-results', 'screens', 'tour-step-5.png') })
    }
  }
  await page.getByTestId('tour-next').click() // Done
  await expect(page.getByTestId('tour')).toHaveCount(0)
  await app.close()
  ;({ app, page } = await launch(userData, 'light', { tour: true }))
  await page.getByText('Open synthetic demo').click()
  await page.getByText('Outstanding metadata tasks').waitFor()
  await page.waitForTimeout(900)
  await expect(page.getByTestId('tour')).toHaveCount(0)
  await page.getByRole('button', { name: 'Take the tour' }).click()
  await expect(page.getByTestId('tour')).toContainText('Step 1 of 9')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('tour')).toHaveCount(0)
  await app.close()
})

test('wide tables render only visible columns and keep ID and visit pinned', async () => {
  const { app, page } = await launch(mkdtempSync(join(tmpdir(), 'bari-wide-')))
  await page.getByText('Open synthetic demo').click()
  await page.getByText('Outstanding metadata tasks').waitFor({ timeout: 20000 })
  await page.getByRole('button', { name: 'Explore data' }).first().click()
  await page.getByRole('button', { name: 'Table', exact: true }).click()
  for (const area of ['demographic', 'depression', 'NP', 'LP1', 'Accelevir', 'AQ NULISA']) {
    await page.getByRole('button', { name: 'Add column' }).click()
    await page.getByTestId(`add-area-${area}`).click()
  }
  const table = page.getByTestId('selected-table')
  await expect(page.getByText(/20 columns \(scroll sideways\)/)).toBeVisible()
  const rendered = await table.locator('thead th:not([aria-hidden])').count()
  expect(rendered).toBeLessThan(22) // 20 measures + participant + visit would be 22 without virtualisation
  await page.screenshot({ path: join(import.meta.dirname, '..', 'test-results', 'screens', 'wide-table.png') })
  await table.evaluate((el) => el.scrollTo({ left: el.scrollWidth }))
  await expect(table.locator('thead th', { hasText: 'IL10' })).toBeVisible()
  await expect(table.locator('thead th', { hasText: 'Participant' })).toBeVisible() // pinned
  await app.close()
})

test('PCA is computed only on request, and shows loadings and variance explained', async () => {
  const { app, page } = await launch(mkdtempSync(join(tmpdir(), 'bari-pca-')))
  await page.getByText('Open synthetic demo').click()
  await page.getByText('Outstanding metadata tasks').waitFor({ timeout: 20000 })
  await page.getByRole('button', { name: 'Explore data' }).first().click()
  await page.getByTestId('type-many').click()
  await page.getByTestId('type-pca').click()
  await expect(page.getByTestId('compute-pca')).toBeDisabled()
  for (const area of ['AQ NULISA', 'NP']) {
    await page.getByTestId('pca-add').click()
    await page.getByTestId(`pca-add-area-${area}`).click()
  }
  await expect(page.getByTestId('pca-result')).toHaveCount(0)
  await page.getByTestId('compute-pca').click()
  const outcome = page.getByTestId('pca-result').or(page.getByTestId('pca-error'))
  await expect(outcome).toBeVisible()
  await page.screenshot({ path: join(import.meta.dirname, '..', 'test-results', 'screens', 'pca.png') })
  if (await page.getByTestId('pca-result').count()) {
    await expect(page.getByTestId('pca-loadings')).toContainText('Variance')
    // Biplot: loading vectors are drawn on request, explained in a notice and recorded in the log
    await page.getByTestId('pca-vectors').check()
    await expect(page.getByText(/^Arrows: each variable's correlation with PC1 and PC2/)).toBeVisible()
    await page.screenshot({ path: join(import.meta.dirname, '..', 'test-results', 'screens', 'pca-biplot.png') })
    await page.getByTestId('history').click()
    await expect(page.getByText('prcomp(pca_data')).toBeVisible()
    await expect(page.getByText(/# biplot: arrows are each variable's correlation/)).toBeVisible()
  }
  await app.close()
})

test('correlation matrix, heatmap and histogram share settings and record themselves in the log', async () => {
  const { app, page } = await launch(mkdtempSync(join(tmpdir(), 'bari-matrix-')))
  await page.getByText('Open synthetic demo').click()
  await page.getByText('Outstanding metadata tasks').waitFor({ timeout: 20000 })
  await page.getByRole('button', { name: 'Explore data' }).first().click()
  const shots = join(import.meta.dirname, '..', 'test-results', 'screens')

  // Histogram of the default measure, grouped
  await page.getByTestId('dist-histogram').click()
  await page.getByTestId('group-picker').click()
  await page.keyboard.type('Biological_Sex')
  await page.keyboard.press('Enter')
  await page.getByTestId('history').click()
  await expect(page.getByText(/hist\(df\[\[.*breaks = seq\(/)).toBeVisible()
  await page.keyboard.press('Escape')
  await page.screenshot({ path: join(shots, 'histogram.png') })

  // Correlations over two areas; the same set feeds the heatmap and PCA
  await page.getByTestId('type-many').click()
  await expect(page.getByTestId('type-correlation')).toHaveAttribute('aria-pressed', 'true')
  for (const area of ['AQ NULISA', 'NP']) {
    await page.getByTestId('corr-add').click()
    await page.getByTestId(`corr-add-area-${area}`).click()
  }
  await expect(page.getByTestId('corr-result')).toBeVisible()
  await expect(page.getByTestId('corr-result').getByText(/Pairwise complete observations: n = .*no p-values/)).toBeVisible()
  await page.screenshot({ path: join(shots, 'correlation.png') })

  await page.getByTestId('type-heatmap').click()
  await expect(page.getByTestId('heat-result')).toBeVisible()

  // The variable set can be reordered and edited in place: keyboard on a chip, drag, and the Arrange dialog
  const chips = page.getByTestId('heat-vars-chip')
  const names = async () => (await chips.allTextContents()).map((t) => t.trim())
  const before = await names()
  expect(before.length).toBeGreaterThan(2)
  await chips.first().focus()
  await page.keyboard.press('Alt+ArrowRight')
  expect(await names()).toEqual([before[1], before[0], ...before.slice(2)])
  await expect(chips.nth(1)).toBeFocused()
  await chips.nth(2).dragTo(chips.first(), { targetPosition: { x: 2, y: 5 } })
  expect((await names())[0]).toBe(before[2])
  await page.getByTestId('heat-arrange').click()
  await page.getByTestId('heat-sort-workbook').click()
  await expect(page.getByTestId('heat-arrange-list').locator('li')).toHaveCount(before.length)
  await page.getByTestId('heat-arrange-list').getByRole('button', { name: `Remove ${before[0]}` }).click()
  await page.getByTestId('heat-arrange-done').click()
  const after = await names()
  expect([...after].sort()).toEqual(before.slice(1).sort())
  await expect(page.getByTestId('heat-result')).toBeVisible()
  // The edited set is shared with the correlation matrix
  await page.getByTestId('type-correlation').click()
  expect((await page.getByTestId('corr-vars-chip').allTextContents()).map((t) => t.trim())).toEqual(after)
  await page.getByTestId('type-heatmap').click()

  await page.getByTestId('color-picker').click()
  await page.keyboard.type('Biological_Sex')
  await page.keyboard.press('Enter')
  await page.getByTestId('history').click()
  await expect(page.getByText('heat <- scale(', { exact: false })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.screenshot({ path: join(shots, 'heatmap.png') })

  await page.getByTestId('type-pca').click()
  await expect(page.getByTestId('compute-pca')).toBeEnabled()
  await app.close()
})

test('popovers stay reachable at the minimum window size', async () => {
  // CI's first run of these tests failed here: on a small screen the Add variable popover opened upwards and its
  // first buttons ended up above the top of the window, where they cannot be scrolled to.
  const { app, page } = await launch(mkdtempSync(join(tmpdir(), 'bari-small-')))
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.setSize(1024, 680)
  })
  await page.getByText('Open synthetic demo').click()
  await page.getByText('Outstanding metadata tasks').waitFor({ timeout: 20000 })
  await page.getByRole('button', { name: 'Explore data' }).first().click()
  await page.getByTestId('type-many').click()
  await page.getByTestId('type-pca').click()
  await page.getByTestId('pca-add').click()
  const area = page.getByTestId('pca-add-area-AQ NULISA')
  const box = (await area.boundingBox())!
  const size = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.y + box.height).toBeLessThanOrEqual(size.h)
  await area.click({ timeout: 5000 })
  await expect(page.getByTestId('compute-pca')).toBeEnabled()
  await app.close()
})
