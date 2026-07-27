import { AxeBuilder } from '@axe-core/playwright'
import { expect, test } from '@playwright/test'

test.describe.configure({ mode: 'serial' })

test('delivers a healthy event and exposes its attempt evidence', async ({
  page,
}) => {
  await page.goto('/')

  await expect(
    page.getByRole('heading', {
      level: 1,
      name: 'Webhook delivery you can inspect under failure',
    }),
  ).toBeVisible()
  await expect(page.getByText('PostgreSQL connected')).toBeVisible()

  await page.getByRole('button', { name: 'Enqueue event' }).click()
  await expect(page.getByRole('status')).toContainText('was enqueued')

  const dialog = page.getByRole('dialog', { name: 'order.created' })
  await expect(dialog).toContainText('Succeeded', { timeout: 15_000 })
  await expect(dialog).toContainText('Attempt timeline')
  await expect(dialog).toContainText('succeeded')
  await expect(dialog).toContainText('HTTP 204')
})

test('makes a permanent receiver rejection visible and replayable', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByLabel('Receiver profile').selectOption('demo-rejected')
  await page.getByRole('button', { name: 'Enqueue event' }).click()

  const dialog = page.getByRole('dialog', { name: 'order.created' })
  await expect(dialog).toContainText('Dead', { timeout: 15_000 })
  await expect(dialog).toContainText('HTTP 422')
  await expect(
    dialog.getByRole('button', { name: 'Replay dead delivery' }),
  ).toBeEnabled()
})

test('has no serious automated accessibility violations', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()

  const results = await new AxeBuilder({ page }).analyze()
  const serious = results.violations.filter(
    ({ impact }) => impact === 'critical' || impact === 'serious',
  )

  expect(serious).toEqual([])
})
