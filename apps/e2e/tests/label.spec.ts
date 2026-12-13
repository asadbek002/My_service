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

/**
 * A thermal printer paired with an Android phone: the print dialog cannot reach it, so the paper goes
 * to it as an ESC/POS picture over Bluetooth LE (Web Bluetooth) or through the RawBT app.
 * The printer and RawBT are stood in for; what they receive is checked byte by byte.
 */
test('an Android phone prints to a Bluetooth thermal printer, or through RawBT; the choice is remembered', async ({ browser }, info) => {
  test.skip(info.project.name !== 'phone', 'one run is enough');
  const token = await tokenFor(OWNER.login, OWNER.password);
  const o = await newOrder(token);
  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const written: number[][] = [], opened: string[] = [];
  await ctx.exposeFunction('__write', (bytes: number[]) => { written.push(bytes); });
  await ctx.exposeFunction('__open', (url: string) => { opened.push(url); });
  await ctx.addInitScript(() => {
    const w = window as unknown as { __write: (b: number[]) => Promise<void>; __open: (u: string) => Promise<void> };
    const ch = { properties: { write: true, writeWithoutResponse: true }, writeValueWithoutResponse: async (d: Uint8Array) => { await w.__write(Array.from(d)); }, writeValue: async (d: Uint8Array) => { await w.__write(Array.from(d)); } };
    const device = { name: 'Label printer', gatt: { connected: false, connect: async () => { device.gatt.connected = true; return { getPrimaryServices: async () => [{ getCharacteristics: async () => [ch] }] }; } } };
    Object.defineProperty(navigator, 'bluetooth', { value: { requestDevice: async () => device } });
    (window as unknown as { __thermalTest: unknown }).__thermalTest = { open: (u: string) => { void w.__open(u); } };
  });
  const page = await ctx.newPage();
  await signIn(page, OWNER.login, OWNER.password);
  await page.goto(`/orders/${o.id}/label`);
  await page.getByRole('radio', { name: 'Stiker 50×30' }).click();

  // First time: the phone asks which printer; Bluetooth goes straight to it.
  await page.getByRole('button', { name: 'Chop etish' }).click();
  await page.getByRole('dialog', { name: 'Qaysi printer' }).getByRole('button', { name: /Bluetooth printer/ }).click();
  await expect(page.getByRole('status')).toContainText('Printerga yuborildi');
  const bytes = written.flat();
  expect(bytes.slice(0, 2)).toEqual([0x1b, 0x40]); // initialise
  // A raster picture 50 mm = 400 dots = 50 bytes a row; a sticker: no feed after it.
  expect(bytes.slice(2, 8)).toEqual([0x1d, 0x76, 0x30, 0x00, 50, 0]);
  const rows = bytes[8]! + bytes[9]! * 256;
  expect(rows).toBeGreaterThan(100);
  expect(bytes.some((b, i) => b === 0xff && i > 10)).toBe(true); // something black was drawn
  expect(written.every(c => c.length <= 180)).toBe(true); // small Bluetooth writes

  // The choice is remembered and can be changed: RawBT gets the same bytes as base64.
  await page.reload();
  await expect(page.getByText('Printer:')).toContainText('Bluetooth printer');
  await page.getByRole('button', { name: "O'zgartirish" }).click();
  await page.getByRole('dialog', { name: 'Qaysi printer' }).getByRole('button', { name: /RawBT/ }).click();
  await expect.poll(() => opened.length).toBe(1);
  expect(opened[0]).toMatch(/^intent:base64,[A-Za-z0-9+/=]+#Intent;scheme=rawbt;package=ru\.a402d\.rawbtprinter;end;$/);
  const raw = Buffer.from(opened[0]!.slice('intent:base64,'.length, opened[0]!.indexOf('#')), 'base64');
  expect([...raw.subarray(0, 8)]).toEqual([0x1b, 0x40, 0x1d, 0x76, 0x30, 0x00, 50, 0]);

  // A receipt on a 58 mm roll: 48 bytes a row (384 dots), fed past the tear bar.
  await page.goto(`/orders/${o.id}/print`);
  await page.getByRole('radio', { name: '58 mm' }).click();
  await page.getByRole('button', { name: 'Chop etish' }).click();
  await expect.poll(() => opened.length).toBe(2);
  const receipt = Buffer.from(opened[1]!.slice('intent:base64,'.length, opened[1]!.indexOf('#')), 'base64');
  expect([...receipt.subarray(2, 8)]).toEqual([0x1d, 0x76, 0x30, 0x00, 48, 0]);
  expect([...receipt.subarray(-3)]).toEqual([0x1b, 0x64, 4]);
  await ctx.close();
});

test('an iPhone browser that can reach Bluetooth (Bluefy) offers the Bluetooth printer, not RawBT', async ({ browser }, info) => {
  test.skip(info.project.name !== 'phone', 'one run is enough');
  const token = await tokenFor(OWNER.login, OWNER.password);
  const o = await newOrder(token);
  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Bluefy/3.5', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const written: number[][] = [];
  await ctx.exposeFunction('__write', (bytes: number[]) => { written.push(bytes); });
  await ctx.addInitScript(() => {
    const w = window as unknown as { __write: (b: number[]) => Promise<void> };
    const ch = { properties: { write: true, writeWithoutResponse: false }, writeValue: async (d: Uint8Array) => { await w.__write(Array.from(d)); } };
    const device = { gatt: { connected: false, connect: async () => { device.gatt.connected = true; return { getPrimaryServices: async () => [{ getCharacteristics: async () => [ch] }] }; } } };
    Object.defineProperty(navigator, 'bluetooth', { value: { requestDevice: async () => device } });
  });
  const page = await ctx.newPage();
  await signIn(page, OWNER.login, OWNER.password);
  await page.goto(`/orders/${o.id}/label`);
  await page.getByRole('button', { name: 'Chop etish' }).click();
  const dialog = page.getByRole('dialog', { name: 'Qaysi printer' });
  await expect(dialog.getByRole('button', { name: /RawBT/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: /Bluetooth printer/ }).click();
  await expect(page.getByRole('status')).toContainText('Printerga yuborildi');
  expect(written.flat().slice(0, 4)).toEqual([0x1b, 0x40, 0x1d, 0x76]);
  await ctx.close();
});

test('a plain iPhone Safari (no Bluetooth for websites) keeps the system print dialog', async ({ browser }, info) => {
  test.skip(info.project.name !== 'phone', 'one run is enough');
  const token = await tokenFor(OWNER.login, OWNER.password);
  const o = await newOrder(token);
  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(() => { Object.defineProperty(navigator, 'bluetooth', { value: undefined }); delete (navigator as unknown as Record<string, unknown>).bluetooth; (window as unknown as { print: () => void }).print = () => { (window as unknown as { __printed: number }).__printed = 1; }; });
  const page = await ctx.newPage();
  await signIn(page, OWNER.login, OWNER.password);
  await page.goto(`/orders/${o.id}/label`);
  await page.getByRole('button', { name: 'Chop etish' }).click();
  await expect(page.getByRole('dialog', { name: 'Qaysi printer' })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __printed?: number }).__printed)).toBe(1);
  await ctx.close();
});

test('an Android phone picks the Bluetooth printer once; after a reload it prints without the device list', async ({ browser }, info) => {
  test.skip(info.project.name !== 'phone', 'one run is enough');
  const token = await tokenFor(OWNER.login, OWNER.password);
  const o = await newOrder(token);
  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  let picks = 0, writes = 0;
  await ctx.exposeFunction('__pick', () => { picks++; });
  await ctx.exposeFunction('__write', () => { writes++; });
  await ctx.addInitScript(() => {
    const w = window as unknown as { __pick: () => Promise<void>; __write: () => Promise<void> };
    const ch = { properties: { write: true, writeWithoutResponse: false }, writeValue: async () => { await w.__write(); } };
    const device = { id: 'printer-1', gatt: { connected: false, connect: async () => ({ getPrimaryServices: async () => [{ getCharacteristics: async () => [ch] }] }) } };
    // Like Chrome: a device picked once is handed back by getDevices on later visits.
    Object.defineProperty(navigator, 'bluetooth', { value: {
      requestDevice: async () => { await w.__pick(); return device; },
      getDevices: async () => (localStorage.getItem('ms_bt_printer') ? [device] : []),
    } });
  });
  const page = await ctx.newPage();
  await signIn(page, OWNER.login, OWNER.password);
  await page.goto(`/orders/${o.id}/label`);
  await page.getByRole('button', { name: 'Chop etish' }).click();
  await page.getByRole('dialog', { name: 'Qaysi printer' }).getByRole('button', { name: /Bluetooth printer/ }).click();
  await expect(page.getByRole('status')).toContainText('Printerga yuborildi');
  expect(picks).toBe(1);
  await page.reload();
  const before = writes;
  await page.getByRole('button', { name: 'Chop etish' }).click();
  await expect(page.getByRole('status')).toContainText('Printerga yuborildi');
  expect(picks, 'no device list the second time').toBe(1);
  expect(writes).toBeGreaterThan(before);
  // "O'zgartirish" forgets it: the list comes back.
  await page.getByRole('button', { name: "O'zgartirish" }).click();
  await page.getByRole('dialog', { name: 'Qaysi printer' }).getByRole('button', { name: /Bluetooth printer/ }).click();
  await expect.poll(() => picks).toBe(2);
  await ctx.close();
});
