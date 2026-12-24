// Full UI workflow on SYNTHETIC fixtures: create → import → filter/QC → agree → save view → restart →
// reproduce → context export → backup → restore, while asserting no network requests were attempted.
import { test, expect, type Page } from '@playwright/test'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { unzipSync, strFromU8 } from 'fflate'
import { launch, mockDialogs, invoke, root } from './helpers'

const fixture = join(root, 'tests/fixtures/demo_workbook.xlsx')
const userData = mkdtempSync(join(tmpdir(), 'bari-e2e-ud-'))
const work = mkdtempSync(join(tmpdir(), 'bari-e2e-work-'))
const shots = join(root, 'test-results', 'e2e')

async function cohortRows(page: Page) {
  const t = await page.getByTestId('cohort-count').innerText()
  return Number(/^(\d+) of/.exec(t)![1])
}

test.describe.configure({ mode: 'serial' })

test('import, select, save, export, back up — all offline', async () => {
  let { app, page } = await launch(userData)
  await mockDialogs(app, { open: [[work], [fixture]] })

  // Create project and import
  await page.getByLabel('New project name').fill('E2E synthetic')
  await page.getByRole('button', { name: /Create project/ }).click()
  await expect(page.getByRole('heading', { name: 'Import a workbook' })).toBeVisible()
  await page.getByRole('button', { name: /Choose file/ }).click()
  await expect(page.getByText('Synthetic Demo Datasheet').first()).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByLabel('Participant identifier column')).toHaveValue('1')
  await page.getByText('I confirm these columns identify participants').click()
  await page.getByRole('button', { name: /Check data/ }).click()
  await expect(page.getByText('participants', { exact: true })).toBeVisible()
  await page.screenshot({ path: join(shots, '01-import-review.png') })
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: /Commit import/ }).click()
  await expect(page.getByText('Outstanding metadata tasks')).toBeVisible()
  await expect(page.getByText('24 participants', { exact: false }).first()).toBeVisible()

  // Explore: QC exclusion + cohort filter
  await page.getByRole('button', { name: 'Explore data' }).first().click()
  await page.getByTestId('qc-picker').click()
  await page.getByLabel('Exclude NULISA sample QC warning').check()
  await page.keyboard.press('Escape')
  await page.getByTestId('add-filter').click()
  await page.getByLabel('Search measures').fill('PHQ')
  await page.keyboard.press('Enter')
  await page.getByLabel('Minimum').fill('5')
  await page.getByRole('button', { name: 'Apply' }).click()
  const rows = await cohortRows(page)
  expect(rows).toBeGreaterThan(0)
  expect(rows).toBeLessThan(24)

  // Table, chart summary and export preview agree on the same rows
  const tableRows = await page.getByTestId('observations-table').locator('tbody tr:not([aria-hidden])').count()
  expect(tableRows).toBe(rows)
  const summaryN = Number(await page.getByTestId('summary').locator('div').nth(1).innerText())
  const excludedOrMissing = await page.locator('td.cell.missing, td.cell.excluded').count()
  expect(summaryN).toBeLessThanOrEqual(rows)
  expect(summaryN + excludedOrMissing).toBeGreaterThanOrEqual(rows - 2) // censored/text entries are reported separately
  await page.screenshot({ path: join(shots, '02-explore.png') })

  // Forced axis bounds: points outside are counted, not silently dropped
  await page.getByTestId('axis-bounds').click()
  await page.getByLabel('Y max').fill('8')
  await page.getByRole('button', { name: 'Apply' }).click()
  await expect(page.getByText(/outside the forced Y bounds/)).toBeVisible()

  // Statistics are offered, then computed only on request
  await page.getByTestId('analyze').click()
  await expect(page.getByTestId('stats-panel')).toHaveCount(0)
  await page.getByTestId('compute-stats').click()
  await expect(page.getByTestId('stats-panel')).toContainText('Shapiro–Wilk')

  // The analysis log shows every step with a fingerprint
  await page.getByTestId('history').click()
  await expect(page.getByTestId('chain-fingerprint')).toHaveText(/^[0-9a-f]{8}$/)
  await expect(page.getByText('Analysis log', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')

  // A transform is applied to the chart and recorded in the log, then undone
  await page.getByTestId('transform-measure').selectOption('log2')
  await page.getByTestId('history').click()
  await expect(page.getByText('Display transforms')).toBeVisible()
  await expect(page.getByText(/log2\(df\[\[/).first()).toBeVisible()
  await page.keyboard.press('Escape')
  // Box-Cox states its estimated λ on the chart and writes it into the log
  await page.getByTestId('transform-measure').selectOption('boxcox')
  await expect(page.getByText(/Box-Cox λ = -?[0-9.]+ for /).first()).toBeVisible()
  await page.getByTestId('history').click()
  await expect(page.getByText(/Box-Cox, λ by maximum likelihood/).first()).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByTestId('transform-measure').selectOption('none')

  // Save view with the suggested name (Enter accepts it)
  await page.getByTestId('save-view').click()
  const suggested = await page.getByTestId('view-name').inputValue()
  expect(suggested).toContain('IL6')
  expect(suggested).toContain('PHQ-9 total score ≥ 5')
  expect(suggested).toContain('excl. sample QC')
  await page.keyboard.press('Enter')
  await expect(page.getByText(`Saved view “${suggested}”`)).toBeVisible()

  // A second view (scatter with a fit) for the compare board
  await page.getByRole('button', { name: 'Two measures' }).click()
  await page.getByTestId('save-view').click()
  await page.keyboard.press('Enter')

  // Compare board: add both views, move a card, export
  await page.getByRole('button', { name: 'Saved views' }).click()
  await page.getByTestId('compare-tab').click()
  await page.getByTestId('new-board').click()
  await page.getByTestId('board-name').fill('E2E board')
  await page.getByTestId('board-add-view').click()
  await page.getByRole('button', { name: 'Add all views' }).click()
  await expect(page.getByTestId('board-card')).toHaveCount(2)
  const head = page.locator('.board-card-head').first()
  const cardTitle = await head.locator('.t').innerText()
  const card = page.getByTestId('board-card').filter({ has: page.locator('.t', { hasText: cardTitle }) })
  // In a small window (CI runs at the minimum size) the board is still moving as its charts load. Bring the card
  // header to the middle of the window, wait until it has stopped moving and is the element under the pointer,
  // and only then drag it.
  await head.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  let box = (await head.boundingBox())!
  await expect
    .poll(async () => {
      const now = (await head.boundingBox())!
      const still = Math.abs(now.x - box.x) < 0.5 && Math.abs(now.y - box.y) < 0.5
      box = now
      const hit = still && (await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.board-card-head'), [now.x + 60, now.y + now.height / 2]))
      // On a slow runner the layout can shift the header out of the middle again; bring it back and look once more.
      if (!hit) await head.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      return hit
    }, { intervals: [300], timeout: 15000 })
    .toBe(true)
  await page.mouse.move(box.x + 60, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + 60, box.y + 120, { steps: 8 })
  await page.mouse.up()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 5000 })
  const movedTop = await card.evaluate((el) => (el as HTMLElement).style.top)
  expect(movedTop).not.toBe('40px')
  const boardSvg = join(work, 'board.svg')
  await mockDialogs(app, { save: [boardSvg] })
  await page.getByRole('button', { name: 'Download board' }).click()
  await page.getByRole('button', { name: /SVG \(vector\)/ }).click()
  await expect(page.getByText(/Board saved as/)).toBeVisible()
  const svgText = readFileSync(boardSvg, 'utf8')
  expect(svgText.startsWith('<svg')).toBe(true)
  expect(svgText).toContain('E2E board')
  expect((svgText.match(/<svg/g) ?? []).length).toBe(3) // board + two embedded charts
  await page.screenshot({ path: join(shots, '03b-board.png') })
  // Notebook package: a folder with each chart's image, data and Python code, and one notebook
  const pkgDir = join(work, 'board-package')
  await mockDialogs(app, { save: [pkgDir] })
  await page.getByRole('button', { name: 'Download board' }).click()
  await page.getByTestId('board-export-notebook').click()
  const dlg = page.getByTestId('board-export-dialog')
  await expect(dlg.locator('tbody tr')).toHaveCount(2)
  for (const box of await dlg.getByRole('checkbox').all()) await box.check() // confirm any quasi-identifier the charts use
  await page.getByTestId('board-export-go').click()
  await expect(page.getByText(/Exported 2 chart\(s\) to the folder/)).toBeVisible()
  await expect(dlg).toHaveCount(0)
  const pkgManifest = JSON.parse(readFileSync(join(pkgDir, 'manifest.json'), 'utf8'))
  expect(pkgManifest.charts).toHaveLength(2)
  const pkgFiles = pkgManifest.files.map((f: { name: string }) => f.name)
  expect(pkgFiles).toContain('board.png')
  expect(pkgFiles.filter((f: string) => /^charts\/\d\d-.+\.png$/.test(f))).toHaveLength(2)
  expect(pkgFiles.filter((f: string) => /^charts\/\d\d-.+\.py$/.test(f))).toHaveLength(2)
  expect(pkgFiles.filter((f: string) => /^data\/\d\d-.+\.csv$/.test(f))).toHaveLength(2)
  for (const f of pkgManifest.files) {
    const bytes = readFileSync(join(pkgDir, f.name))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(f.sha256)
    if (f.name.endsWith('.png')) expect(bytes.byteLength).toBeGreaterThan(5000) // a drawn chart, not an empty canvas
    else expect(bytes.toString('utf8')).not.toMatch(/DEMO-\d\d/)
  }
  const nb = JSON.parse(readFileSync(join(pkgDir, pkgFiles.find((f: string) => f.endsWith('.ipynb'))), 'utf8'))
  expect(nb.cells.filter((c: { cell_type: string }) => c.cell_type === 'code')).toHaveLength(2)
  expect(nb.cells.filter((c: { attachments?: object }) => c.attachments)).toHaveLength(2)
  await page.getByRole('button', { name: 'Explore data' }).first().click()
  await page.getByRole('button', { name: 'Distribution' }).click()

  // Export preview rows equal selection rows
  await page.getByRole('button', { name: 'Export', exact: true }).click()
  await expect(page.getByTestId('export-preview')).toContainText('participant_key')
  const csv = await page.getByTestId('export-preview').innerText()
  expect(csv.trim().split('\n').length - 1).toBe(rows)
  expect(csv).not.toMatch(/DEMO-\d\d/)
  await page.getByTestId('question').fill('Exploratory: describe IL6 among participants with PHQ-9 ≥ 5.')
  const zipPath = join(work, 'context.zip')
  await mockDialogs(app, { save: [zipPath] })
  await page.getByTestId('write-export').click()
  await expect(page.getByRole('heading', { name: 'Package written' })).toBeVisible()
  await page.screenshot({ path: join(shots, '03-export.png') })
  const files = unzipSync(new Uint8Array(readFileSync(zipPath)))
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  expect(Object.keys(files).sort()).toEqual(['analysis_log.R', 'analysis_register.json', 'analysis_request.md', 'data_dictionary.csv', 'manifest.json', 'quality_flags.csv', 'selected_data.csv', 'study_context.md'])
  for (const f of manifest.files) expect(createHash('sha256').update(files[f.name]).digest('hex')).toBe(f.sha256)
  expect(manifest.selection.rows).toBe(rows)
  expect(JSON.stringify(manifest)).not.toContain(work)

  // No network attempts so far
  const net1 = await invoke<{ blocked: unknown[] }>(page, 'app:networkLog')
  expect(net1.blocked).toEqual([])
  await app.close()

  // Restart and reproduce the saved view
  ;({ app, page } = await launch(userData))
  await page.getByText('E2E synthetic').first().click()
  await page.getByRole('button', { name: 'Saved views' }).click()
  await page.getByTestId('open-view').first().click()
  await expect(page.getByText('reproduced exactly as saved')).toBeVisible()
  expect(await cohortRows(page)).toBe(rows)
  await page.screenshot({ path: join(shots, '04-reopened-view.png') })

  // The board and its layout survived the restart
  await page.getByRole('button', { name: 'Saved views' }).click()
  await page.getByTestId('compare-tab').click()
  await page.getByText('E2E board').click()
  await expect(page.getByTestId('board-card')).toHaveCount(2)
  expect(await page.getByTestId('board-card').filter({ has: page.locator('.t', { hasText: cardTitle }) }).evaluate((el) => (el as HTMLElement).style.top)).toBe(movedTop)

  // Backup with a passphrase, close, restore: a wrong passphrase is refused, the right one restores
  const backupPath = join(work, 'backup.bariproj.enc')
  await mockDialogs(app, { save: [backupPath], open: [[backupPath], [work]] })
  await page.getByTestId('backup').click()
  await expect(page.getByTestId('backup-encrypted')).toBeDisabled()
  await page.getByLabel('Backup passphrase', { exact: true }).fill('synthetic passphrase')
  await page.getByLabel('Repeat backup passphrase').fill('synthetic passphrase')
  await page.getByTestId('backup-encrypted').click()
  await expect(page.getByText(/Backup saved: .*encrypted/)).toBeVisible()
  // The file is not a readable ZIP and does not contain the project name or a participant identifier in clear text.
  const encrypted = readFileSync(backupPath)
  expect(encrypted.subarray(0, 8).toString('ascii')).toBe('BARIENC1')
  expect(encrypted.includes(Buffer.from('E2E synthetic'))).toBe(false)
  expect(encrypted.includes(Buffer.from('DEMO-'))).toBe(false)
  await page.getByTestId('close-project').click()
  await page.getByText('Restore a backup').click()
  const prompt = page.getByTestId('restore-passphrase')
  await expect(prompt).toContainText('is encrypted')
  await prompt.getByLabel('Backup passphrase').fill('not the passphrase')
  await prompt.getByRole('button', { name: 'Restore' }).click()
  await expect(prompt).toContainText('does not open this backup')
  await prompt.getByLabel('Backup passphrase').fill('synthetic passphrase')
  await prompt.getByRole('button', { name: 'Restore' }).click()
  await expect(page.getByText(/Backup restored and verified.*Records verified/)).toBeVisible()
  await expect(page.getByText('Outstanding metadata tasks')).toBeVisible()
  expect(existsSync(join(work, 'E2E synthetic (restored).bariproj', 'workspace.sqlite'))).toBe(true)
  const net2 = await invoke<{ blocked: unknown[] }>(page, 'app:networkLog')
  expect(net2.blocked).toEqual([])
  await app.close()
})
