import { test, expect } from '@playwright/test';

// Uses the model that the backend is configured with, so answers can be slow.
test.setTimeout(240_000);
const ANSWER = { timeout: 90_000 };

test('the chat and the controls change the same settings', async ({ page }) => {
  await page.goto('/tool');
  const message = page.getByRole('textbox', { name: 'Message' });
  const isOn = await message.waitFor({ timeout: 5_000 }).then(() => true, () => false);
  test.skip(!isOn, 'The backend has no model. See docs/local_model.md.');
  const send = async (text: string) => {
    await message.fill(text);
    await message.press('Enter');
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible(ANSWER);
  };

  await send('Put more tiles in Y');
  const settings = page.getByRole('button', { name: 'Settings' });
  await settings.click();
  const y = page.getByLabel('Y tiles');
  await expect.poll(async () => Number(await y.inputValue())).toBeGreaterThan(1);

  await y.fill('8');
  await y.press('Enter');
  await send('Set the Y tiles to half of that');
  await expect(y).toHaveValue('4');

  await page.reload();
  await expect(page.getByText('Set the Y tiles to half of that')).toBeVisible();
  await settings.click();
  await expect(y).toHaveValue('4');

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(y).toHaveValue('8');
});
