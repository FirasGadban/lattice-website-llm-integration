import { test, expect } from '@playwright/test';
import { openManualPage } from './manual-page';

test('clicking Make Lattice without an uploaded file shows a visible error', async ({ page }) => {
  await openManualPage(page);
  await page.getByRole('button', { name: 'Make Lattice' }).click();

  const alert = page.getByRole('alert');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('Please upload a 3D file first');
});
