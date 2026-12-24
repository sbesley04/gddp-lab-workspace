// A legend profile through the UI, on the SYNTHETIC demo workbooks: a formatting decision is saved as a profile, a
// second import is made without carrying curation over, and the profile is previewed, then applied to it.
import { test, expect } from '@playwright/test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launch, mockDialogs, root } from './helpers'

test('a legend profile saved from one import is previewed and applied to another', async () => {
  const work = mkdtempSync(join(tmpdir(), 'bari-e2e-profile-'))
  const profilePath = join(work, 'lab.legend-profile.json')
  const { app, page } = await launch(mkdtempSync(join(tmpdir(), 'bari-e2e-profile-ud-')))
  await mockDialogs(app, { open: [[work], [join(root, 'tests/fixtures/demo_workbook.xlsx')], [join(root, 'tests/fixtures/demo_workbook_v2.xlsx')], [profilePath]], save: [profilePath] })
  const importCurrent = async (carry: boolean) => {
    await page.getByRole('button', { name: /Choose file/ }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByText('I confirm these columns identify participants').click()
    await page.getByRole('button', { name: /Check data/ }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    if (!carry) await page.getByRole('checkbox', { name: /Carry curator metadata/ }).uncheck()
    await page.getByRole('button', { name: /Commit import/ }).click()
  }
  await page.getByLabel('New project name').fill('E2E profile')
  await page.getByRole('button', { name: /Create project/ }).click()
  await importCurrent(true)
  await expect(page.getByText('Outstanding metadata tasks')).toBeVisible()

  // Decide one colour, then save the decision as a profile.
  await page.getByRole('button', { name: 'Data quality' }).click()
  await expect(page.getByTestId('save-legend-profile')).toBeDisabled()
  await page.getByRole('button', { name: /Reject/ }).first().click()
  await page.getByPlaceholder(/Reason/).fill('Not a QC colour (synthetic)')
  await page.getByRole('button', { name: 'Record decision' }).click()
  await expect(page.getByText('Decision recorded.')).toBeVisible()
  await page.getByTestId('save-legend-profile').click()
  await page.getByLabel('Profile name').fill('Synthetic lab template')
  await page.getByRole('button', { name: /Choose where to save/ }).click()
  await expect(page.getByText(/Saved 1 formatting decision\(s\)/)).toBeVisible()
  const saved = JSON.parse(readFileSync(profilePath, 'utf8'))
  expect(saved).toMatchObject({ schema: 'bari-legend-profile/1', name: 'Synthetic lab template' })
  expect(JSON.stringify(saved)).not.toMatch(/DEMO-|synthetic\)/)

  // A second import, curation not carried: the colour is undecided again until the profile is applied.
  await page.getByRole('button', { name: 'Import workbook' }).click()
  await importCurrent(false)
  await expect(page.getByText(/Imported as dataset v2/)).toBeVisible()
  await page.getByRole('button', { name: 'Data quality' }).click()
  await page.getByTestId('apply-legend-profile').click()
  const dialog = page.getByTestId('legend-profile-dialog')
  await expect(dialog).toContainText('Synthetic lab template')
  await expect(page.getByTestId('legend-profile-summary')).toHaveText('1 decision(s) will be recorded.')
  await page.screenshot({ path: join(root, 'test-results', 'e2e', 'legend-profile-01.png') })
  await page.getByTestId('confirm-legend-profile').click()
  await expect(page.getByText(/Legend profile applied: 1 decision\(s\) recorded/)).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText(/From legend profile "Synthetic lab template"/)).toBeVisible()
  await app.close()
})
