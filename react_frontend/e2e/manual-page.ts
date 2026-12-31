import type { Page } from '@playwright/test';

/** Open the tool page with the manual controls, whether the backend has a model or not. */
export async function openManualPage(page: Page) {
  await page.goto('/tool');
  const manual = page.getByRole('button', { name: 'Set it up by hand' });
  await manual.click({ timeout: 2_000 }).catch(() => {}); // Not there when the chat is off.
}
