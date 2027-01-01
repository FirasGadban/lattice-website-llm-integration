import { readFile } from 'fs/promises';
import { test, expect, type Locator, type Page } from '@playwright/test';

// Uses the model that the backend is configured with, so answers can be slow.
test.setTimeout(240_000);
const ANSWER = { timeout: 90_000 };

/** Opens the chat and returns a function that sends a message and waits for the end of the answer. */
async function openChat(page: Page) {
  await page.goto('/tool');
  const message = page.getByRole('textbox', { name: 'Message' });
  const isOn = await message.waitFor({ timeout: 5_000 }).then(() => true, () => false);
  test.skip(!isOn, 'The backend has no model. See docs/local_model.md.');
  return async (text: string) => {
    await message.fill(text);
    await message.press('Enter');
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible(ANSWER);
  };
}

test('the chat and the controls change the same settings', async ({ page }) => {
  const send = await openChat(page);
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

test('a new chat keeps the settings', async ({ page }) => {
  const send = await openChat(page);
  await send('Set the Y tiles to 4');
  await page.getByRole('button', { name: 'New chat' }).click();
  await expect(page.getByText('Set the Y tiles to 4')).toBeHidden();
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByLabel('Y tiles')).toHaveValue('4');

  await send('hello');
  await page.reload();
  await expect(page.getByText('hello', { exact: true })).toBeVisible();
  await expect(page.getByText('Set the Y tiles to 4')).toBeHidden();
});

test('the chat builds and exports the same lattice as the page', async ({ page }) => {
  // Playwright cannot use the system's Save window, so the page falls back to a normal download.
  await page.addInitScript(() => Reflect.deleteProperty(window, 'showSaveFilePicker'));
  const send = await openChat(page);
  const download = async (button: Locator) => {
    const [file] = await Promise.all([page.waitForEvent('download'), button.click()]);
    return readFile(await file.path());
  };

  await send('Use the DiskSimpleSrf surface with extrusion, and build it');
  await send('Export it as OBJ');
  const fromChat = await download(page.getByRole('button', { name: 'Download OBJ' }));
  expect(fromChat.length).toBeGreaterThan(1000);
  await expect(page.getByText('The settings changed after this lattice was built.')).toBeHidden();

  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Export Lattice' }).click();
  expect(await download(page.getByText('Export OBJ'))).toEqual(fromChat);

  await send('Set the Y tiles to 3. Do not build. Then export the last build as IGS');
  await expect(page.getByText('The settings changed after this lattice was built.')).toBeVisible();
  expect((await download(page.getByRole('button', { name: 'Download IGS' }))).length).toBeGreaterThan(1000);
});
