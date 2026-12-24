// In-app confirm dialog, unsaved-changes guard, double-submit guards, filter validation and pending board saves, on
// the SYNTHETIC demo only.
import { test, expect, type Page } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launch, mockDialogs, invoke, root } from './helpers'

async function openDemo(page: Page) {
  await page.getByText('Open synthetic demo').click()
  await page.getByText('Outstanding metadata tasks').waitFor({ timeout: 20000 })
}

const nav = (page: Page, name: string) => page.getByRole('navigation').getByRole('button', { name })

test('confirm dialog, double submit, filter validation, unsaved metadata and board saves', async () => {
  const { app, page } = await launch(mkdtempSync(join(tmpdir(), 'bari-guards-')))
  await openDemo(page)
  await page.getByRole('button', { name: 'Explore data' }).first().click()

  // Filter range: min > max and a blank bound are refused with a visible reason, and Apply stays disabled.
  const before = await page.getByTestId('cohort-count').innerText()
  await page.getByTestId('add-filter').click()
  await page.getByLabel('Search measures').fill('PHQ')
  await page.keyboard.press('Enter')
  const apply = page.getByRole('button', { name: 'Apply' })
  await page.getByLabel('Minimum').fill('5')
  await page.getByLabel('Maximum').fill('2')
  await expect(page.getByTestId('range-error')).toContainText('greater than the maximum')
  await expect(apply).toBeDisabled()
  await page.getByLabel('Maximum').fill('')
  await page.getByLabel('Minimum').fill('  ')
  await expect(page.getByTestId('range-error')).toContainText('blank')
  await expect(apply).toBeDisabled()
  await page.getByLabel('Minimum').fill('abc')
  await expect(page.getByTestId('range-error')).toContainText('not a number')
  await page.getByLabel('Minimum').fill('5')
  await expect(page.getByTestId('range-error')).toHaveCount(0)
  await expect(apply).toBeEnabled()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByTestId('cohort-count')).toHaveText(before)

  // Save view: two clicks, then two Enters, in the same task (before any re-render) save one view each time.
  await page.getByTestId('save-view').click()
  await page.getByTestId('view-name').waitFor()
  await page.evaluate(() => {
    const b = document.querySelector<HTMLButtonElement>('[data-testid="confirm-save-view"]')!
    b.click()
    b.click()
  })
  await expect(page.getByTestId('view-name')).toHaveCount(0)
  await page.getByTestId('save-view').click()
  await page.getByTestId('view-name').fill('Second view')
  await page.evaluate(() => {
    const i = document.querySelector<HTMLInputElement>('[data-testid="view-name"]')!
    for (let n = 0; n < 2; n++) i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await expect(page.getByTestId('view-name')).toHaveCount(0)
  await expect.poll(async () => (await invoke(page, 'views:list')).length).toBe(2)

  // Deleting a view asks in an alert dialog: focus starts on Cancel, Tab stays inside, Escape cancels.
  await nav(page, 'Saved views').click()
  await expect(page.getByTestId('saved-view')).toHaveCount(2)
  await page.getByRole('button', { name: 'Delete Second view' }).click()
  const dialog = page.getByRole('alertdialog', { name: /Delete saved view “Second view”/ })
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('confirm-cancel')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('confirm-ok')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('confirm-cancel')).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByTestId('confirm-ok')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('saved-view')).toHaveCount(2)
  await page.getByRole('button', { name: 'Delete Second view' }).click()
  await page.getByTestId('confirm-ok').click()
  await expect(page.getByTestId('saved-view')).toHaveCount(1)

  // New board: a double click creates one board.
  await page.getByTestId('compare-tab').click()
  await page.evaluate(() => {
    const b = document.querySelector<HTMLButtonElement>('[data-testid="new-board"]')!
    b.click()
    b.click()
  })
  await page.getByTestId('board-name').waitFor()
  expect((await invoke(page, 'boards:list')).length).toBe(1)

  // A note typed just before leaving the page is saved before the page changes (no 600 ms autosave wait).
  await page.getByRole('button', { name: 'Note', exact: true }).click()
  await page.locator('.board-note').fill('Saved on leaving')
  await nav(page, 'Overview').click()
  await expect(page.getByText('Outstanding metadata tasks')).toBeVisible()
  const [board] = await invoke(page, 'boards:list')
  expect(JSON.stringify(await invoke(page, 'boards:get', { id: board.id }))).toContain('Saved on leaving')

  // Unsaved metadata: other pages and other measures ask first; Escape keeps the draft.
  await nav(page, 'Measurements').click()
  const unit = page.locator('#meta-unit')
  await unit.fill('draft unit')
  await nav(page, 'Overview').click()
  const discard = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
  await expect(discard).toBeVisible()
  await expect(page.getByRole('button', { name: 'Keep editing' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(discard).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Measurements', exact: true })).toBeVisible()
  await expect(unit).toHaveValue('draft unit')
  await page.getByRole('listbox', { name: 'Measures' }).focus()
  await page.keyboard.press('ArrowDown')
  await expect(discard).toBeVisible()
  await page.getByRole('button', { name: 'Keep editing' }).click()
  await expect(unit).toHaveValue('draft unit')
  // Focus goes back to where it was a moment after the dialog closes. When that comes late, as on a busy computer, it
  // must not pull focus from where the user has moved it since.
  await page.evaluate(() => {
    const now = window.setTimeout
    window.setTimeout = ((f: TimerHandler, t = 0, ...a: unknown[]) => now(f, t < 10 ? t + 400 : t, ...a)) as typeof window.setTimeout
  })
  await nav(page, 'Overview').click()
  await expect(discard).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(discard).toHaveCount(0)
  await page.getByRole('listbox', { name: 'Measures' }).focus()
  await page.waitForTimeout(700)
  await expect(page.getByRole('listbox', { name: 'Measures' })).toBeFocused()
  await nav(page, 'Overview').click()
  await page.getByRole('button', { name: 'Discard changes' }).click()
  await expect(page.getByText('Outstanding metadata tasks')).toBeVisible()

  // Closing the project right after a board edit waits for the save: no "no project" error afterwards.
  await nav(page, 'Saved views').click()
  await page.getByTestId('compare-tab').click()
  await page.getByRole('button', { name: /Open board/ }).click()
  await page.locator('.board-note').fill('Edited just before closing')
  await page.getByTestId('close-project').click()
  await expect(page.getByText('Open synthetic demo')).toBeVisible()
  await page.waitForTimeout(1200)
  await expect(page.locator('.toast.error')).toHaveCount(0)
  await app.close()
})

test('a metadata draft is not carried into another dataset version', async () => {
  const { app, page } = await launch(mkdtempSync(join(tmpdir(), 'bari-guards-v-')))
  await openDemo(page)
  await mockDialogs(app, { open: [[join(root, 'tests/fixtures/demo_workbook_v2.xlsx')], [join(root, 'tests/fixtures/demo_workbook.xlsx')]] })
  await page.getByRole('button', { name: 'Import workbook' }).click()
  await page.getByRole('button', { name: /Choose file/ }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByText('I confirm these columns identify participants').click()
  await page.getByRole('button', { name: /Check data/ }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: /Commit import/ }).click()
  await expect(page.getByText(/Imported as dataset v2/)).toBeVisible()

  await nav(page, 'Measurements').click()
  const unit = page.locator('#meta-unit')
  const stored = await unit.inputValue()
  await unit.fill('draft unit')
  const switcher = page.getByRole('button', { name: 'Switch dataset version' })
  await expect(switcher).toContainText('v2')
  const discard = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' })

  // "Open v1" for an already-imported file is navigation too: it asks, and declining keeps v2 and the draft.
  await page.getByRole('button', { name: 'Import workbook' }).click()
  await page.getByRole('button', { name: /Choose file/ }).click()
  const openV1 = page.getByRole('button', { name: 'Open v1' })
  await openV1.focus()
  await page.keyboard.press('Enter')
  await expect(discard).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(discard).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Import a workbook' })).toBeVisible()
  // Focus returns to the button that opened the question, inside the wizard, not to the page body.
  await expect(openV1).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: 'Import a workbook' })).toHaveCount(0)
  await expect(switcher).toContainText('v2')
  await expect(unit).toHaveValue('draft unit')

  await switcher.click()
  await page.locator('.popover .list-item', { hasText: /^v1 ·/ }).click()
  await expect(discard).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(switcher).toContainText('v2')
  await expect(unit).toHaveValue('draft unit')

  await switcher.click()
  await page.locator('.popover .list-item', { hasText: /^v1 ·/ }).click()
  await page.getByRole('button', { name: 'Discard changes' }).click()
  await expect(switcher).toContainText('v1')
  await expect(unit).toHaveValue(stored)
  await expect(page.getByTestId('save-metadata')).toHaveCount(0)
  await app.close()
})
