import { OWNER } from '../env';
import { expect, newOrder, signIn, test, tokenFor } from './fixtures';

/** The label stuck on the back of a device taken in: whose it is and what is wrong, nothing of the receipt. */
test('a device label shows the order, the customer, the phone and the fault; its size is remembered', async ({ page }) => {
  const token = await tokenFor(OWNER.login, OWNER.password);
  const o = await newOrder(token);
  await signIn(page, OWNER.login, OWNER.password);
  await page.goto('/orders/' + o.id);
  await page.getByRole('link', { name: 'Yorliq chiqarish' }).click();
  await expect(page).toHaveURL(new RegExp(`/orders/${o.id}/label$`));

  const label = page.getByTestId('device-label');
  await expect(label).toContainText(o.number);
  await expect(label).toContainText(o.name);
  const d = o.phone.slice(-4);
  await expect(label).toContainText(new RegExp(`${d.slice(0, 2)}\\s?${d.slice(2)}$|${d.slice(0, 2)}\\s?${d.slice(2)}\\D`));
  await expect(label).toContainText('Nosozlik: Tekshiruv');
  // Not the receipt: no prices, no QR, no shop details.
  await expect(label).not.toContainText(/JAMI|so'm|skanerlang/);
  await expect(label.locator('svg')).toHaveCount(0);

  // A 40×30 sticker: the label is exactly that size, and the choice stays for next time.
  await page.getByRole('radio', { name: 'Stiker 40×30' }).click();
  const box = (await label.boundingBox())!;
  expect(Math.round(box.width / 96 * 25.4)).toBe(40);
  expect(Math.round(box.height / 96 * 25.4)).toBe(30);
  await page.reload();
  await expect(page.getByRole('radio', { name: 'Stiker 40×30' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('device-label')).toContainText(o.number);
});

test('a just-taken-in order offers the label next to the receipt', async ({ page }) => {
  const token = await tokenFor(OWNER.login, OWNER.password);
  const o = await newOrder(token);
  await signIn(page, OWNER.login, OWNER.password);
  await page.goto(`/orders/${o.id}?new=1`);
  await expect(page.getByRole('link', { name: 'Yorliq', exact: true })).toHaveAttribute('href', `/orders/${o.id}/label`);
  await expect(page.getByRole('link', { name: 'Chek chiqarish' }).first()).toBeVisible();
});
