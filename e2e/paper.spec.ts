// From a chart to a paper on the SYNTHETIC demo: add charts, join them, make Table 1, export, and open every file written.
import { test, expect } from '@playwright/test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { unzipSync, strFromU8 } from 'fflate'
import { launch, mockDialogs, invoke } from './helpers'

const walk = (dir: string, base = ''): string[] => readdirSync(join(dir, base)).flatMap((f) => (statSync(join(dir, base, f)).isDirectory() ? walk(dir, join(base, f)) : [join(base, f)]))

test('a chart becomes a figure, and the paper exports as Word, PDF, PNG and tables', async () => {
  const out = mkdtempSync(join(tmpdir(), 'bari-paper-'))
  const { app, page } = await launch(mkdtempSync(join(tmpdir(), 'bari-ud-')))
  const shot = (n: string) => page.screenshot({ path: join(import.meta.dirname, '..', 'test-results', 'screens', `paper-${n}.png`) })
  await mockDialogs(app, { save: [join(out, 'My paper')] })
  await page.getByText('Open synthetic demo').click()
  await page.getByText('Outstanding metadata tasks').waitFor()

  // The empty page says how to start
  await page.locator('.nav').getByRole('button', { name: 'Paper' }).click()
  await expect(page.getByTestId('paper-empty')).toBeVisible()
  await page.getByRole('button', { name: 'Go to Explore' }).click()

  // Figure 1: a grouped distribution with its test
  await page.getByTestId('group-picker').click()
  await page.getByLabel('Search measures').fill('Sex')
  await page.keyboard.press('Enter')
  await page.getByTestId('analyze').click()
  await page.getByTestId('compute-stats').click()
  await expect(page.getByTestId('stats-panel')).toBeVisible()
  await shot('explore')
  await page.getByTestId('add-to-paper').click()
  await expect(page.getByText('Added to your paper as Figure 1.')).toBeVisible()
  // Pressing it again does not add the same chart twice
  await page.getByTestId('add-to-paper').click()
  await expect(page.getByText('This chart is already Figure 1 in your paper.')).toBeVisible()
  // Figure 2: two measures
  await page.getByRole('button', { name: 'Two measures' }).click()
  await page.getByTestId('add-to-paper').click()
  await expect(page.getByText('Added to your paper as Figure 2.')).toBeVisible()

  await page.locator('.nav').getByRole('button', { name: 'Paper' }).click()
  await expect(page.getByTestId('paper-figure')).toHaveCount(2)
  await expect(page.getByTestId('paper-figure').locator('img')).toHaveCount(2)
  await expect(page.getByTestId('figure-legend').first()).toContainText('n = ')
  await expect(page.getByTestId('paper-checks')).toBeVisible()
  await shot('two-figures')

  // In the smallest window the page is one column, and the checklist must not lie over the figures' buttons
  const size = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    const before = w.getSize()
    w.setSize(...(w.getMinimumSize() as [number, number]))
    return before as [number, number]
  })
  await shot('small')
  // Joined into one figure with panels A and B
  await page.getByRole('button', { name: 'Join with Figure 1' }).click()
  await expect(page.getByTestId('paper-figure')).toHaveCount(1)
  await expect(page.getByTestId('figure-legend')).toContainText('(B)')
  await page.getByTestId('paper-title').fill('Synthetic demonstration')
  // Changing page while a title is still being typed keeps it
  await page.keyboard.press('ControlOrMeta+2')
  await expect(page.getByRole('heading', { name: 'Explore data' })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+6')
  await expect(page.getByTestId('paper-title')).toHaveValue('Synthetic demonstration')
  await page.getByTestId('paper-add-table').click()
  await expect(page.getByTestId('paper-table').locator('table')).toBeVisible()
  await expect(page.getByTestId('paper-results')).toBeVisible()
  await shot('joined')
  await page.getByTestId('paper-table').scrollIntoViewIfNeeded()
  await shot('table')
  await app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setSize(...s), size)

  // Editing a chart from the paper replaces it there
  await page.getByRole('button', { name: 'Edit chart A' }).click()
  await expect(page.getByText('You are editing Figure 1')).toBeVisible()
  await page.getByTestId('group-picker').click()
  await page.getByRole('option', { name: /No grouping/ }).or(page.getByRole('button', { name: /No grouping/ })).last().click()
  await page.getByTestId('add-to-paper').click()
  await expect(page.getByTestId('paper-figure')).toHaveCount(1)
  await expect(page.getByTestId('paper-title')).toHaveValue('Synthetic demonstration') // the draft is kept
  await expect(page.getByTestId('paper-figure').locator('img')).toBeVisible()

  // Export
  await page.getByTestId('paper-export').click()
  await shot('export-dialog')
  await page.getByTestId('paper-export-go').click()
  await expect(page.getByTestId('paper-export-dialog')).toHaveCount(0, { timeout: 30000 })
  const folder = join(out, readdirSync(out)[0])
  const files = walk(folder)
  for (const f of ['Draft.docx', 'README.md', 'manifest.json', join('figures', 'Figure 1.pdf'), join('figures', 'Figure 1.png'), join('figures', 'Figure 1.svg'), join('tables', 'Table 1.csv'), join('tables', 'All tests.csv')]) expect(files).toContain(f)
  expect(files.some((f) => f.includes('data and code'))).toBe(false) // only when asked for

  // One PDF page at the printed size, with vector text
  const pdf = readFileSync(join(folder, 'figures', 'Figure 1.pdf')).toString('latin1')
  expect(pdf.startsWith('%PDF-')).toBe(true)
  expect(pdf.match(/\/Type\s*\/Page\b/g)).toHaveLength(1)
  const box = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)/.exec(pdf)!
  expect(Number(box[1])).toBeGreaterThan((183 / 25.4) * 72 - 2)
  expect(Number(box[1])).toBeLessThan((183 / 25.4) * 72 + 2)
  expect(pdf).toContain('/Font')
  // 183 mm at 600 dpi
  const png = readFileSync(join(folder, 'figures', 'Figure 1.png'))
  expect(Math.abs(png.readUInt32BE(16) - (183 / 25.4) * 600)).toBeLessThan(6)
  // The Word file holds the title, the legend and the picture
  const doc = unzipSync(readFileSync(join(folder, 'Draft.docx')))
  const text = strFromU8(doc['word/document.xml'])
  expect(text).toContain('Synthetic demonstration')
  expect(text).toContain('Figure 1')
  expect(Object.keys(doc).some((f) => /^word\/media\/.+\.png$/.test(f))).toBe(true)
  // No participant identifier in any text file
  const ids = await page.evaluate(async () => {
    const p = await (window as any).bari.invoke('project:current')
    const s = await (window as any).bari.invoke('data:snapshot', { datasetVersionId: p.data.versions[0].id, asOf: null })
    return [...new Set(s.data.rows.map((r: any) => r.participantId))] as string[]
  })
  expect(ids.length).toBeGreaterThan(5)
  expect(ids.every((id) => !/^\d{1,3}$/.test(id))).toBe(true) // long enough to be told apart from a result
  const all = [text, ...files.filter((f) => /\.(csv|md|json|svg)$/.test(f)).map((f) => readFileSync(join(folder, f), 'utf8'))].join('\n')
  expect(ids.filter((id) => new RegExp(`(^|[^\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(all))).toEqual([])
  expect(existsSync(join(folder, 'data and code'))).toBe(false)
  expect((await invoke<{ blocked: unknown[] }>(page, 'app:networkLog')).blocked).toEqual([])

  // Taking out the chart Table 1 describes is pointed out, and another figure can be chosen for it
  await page.getByRole('button', { name: 'Split panels' }).click()
  await expect(page.getByTestId('paper-figure')).toHaveCount(2)
  await page.getByRole('button', { name: 'Remove Figure 1' }).click()
  await expect(page.getByTestId('paper-figure')).toHaveCount(1)
  await expect(page.getByTestId('paper-checks')).toContainText('Table 1 describes a chart that is not in the paper')
  await page.getByTestId('table-source').selectOption({ index: 1 })
  await expect(page.getByTestId('paper-checks')).not.toContainText('Table 1 describes a chart')
  await expect(page.getByTestId('paper-table').locator('table')).toBeVisible()
  if (process.env.BARI_KEEP_PAPER) console.log(`PAPER ${folder}`)
  await app.close()
})
