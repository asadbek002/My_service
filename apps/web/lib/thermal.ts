'use client';
import { toCanvas } from 'html-to-image';

/**
 * Printing a receipt or a device label on a thermal printer connected to the phone (Bluetooth), where
 * the browser's print dialog cannot reach it (the Android app has none, and Android's print service does
 * not know these printers). The paper is drawn as a black-and-white picture at the printer's resolution
 * and sent in the printers' common language, ESC/POS ("GS v 0" raster image):
 *  - straight over Bluetooth Low Energy (Web Bluetooth, Chrome on Android), or
 *  - through the free RawBT app, which talks to classic Bluetooth printers too.
 */

export type PrintVia = 'bluetooth' | 'rawbt' | 'system';
const VIA_KEY = 'ms_print_via';
export function savedPrintVia(): PrintVia | null {
  try { const v = localStorage.getItem(VIA_KEY); return v === 'bluetooth' || v === 'rawbt' || v === 'system' ? v : null; } catch { return null; }
}
export function savePrintVia(v: PrintVia) { try { localStorage.setItem(VIA_KEY, v); } catch { /* private storage */ } }

export const isAndroid = () => typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
export const hasWebBluetooth = () => typeof navigator !== 'undefined' && typeof (navigator as unknown as { bluetooth?: { requestDevice?: unknown } }).bluetooth?.requestDevice === 'function';
/** An iPhone or iPad browser (Safari has no Web Bluetooth; Bluefy and the like do). */
export const isIos = () => typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent);

/** Printable dots across the paper at 203 dpi: 58 mm rolls print 48 mm (384), 80 mm print 72 mm (576). */
export function dotsFor(paperMm: number) {
  if (paperMm >= 80) return 576;
  if (paperMm >= 58) return 384;
  return Math.floor(paperMm) * 8; // stickers: the label's width (8 dots a millimetre)
}

/** The element drawn at `dots` wide, as black and white rows (1 bit a dot, 8 dots a byte). */
export async function rasterize(el: HTMLElement, dots: number) {
  const cssWidth = el.getBoundingClientRect().width;
  const canvas = await toCanvas(el, { pixelRatio: dots / cssWidth, backgroundColor: '#ffffff', cacheBust: true });
  const width = Math.min(dots, canvas.width), height = canvas.height;
  const px = canvas.getContext('2d')!.getImageData(0, 0, width, height).data;
  const bytesPerRow = Math.ceil(width / 8);
  const bits = new Uint8Array(bytesPerRow * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      // Luminance; transparent counts as white. Below the threshold prints as a dot.
      const lum = px[i + 3]! < 128 ? 255 : 0.299 * px[i]! + 0.587 * px[i + 1]! + 0.114 * px[i + 2]!;
      if (lum < 150) bits[y * bytesPerRow + (x >> 3)]! |= 0x80 >> (x & 7);
    }
  }
  return { bits, bytesPerRow, height };
}

/** ESC/POS: initialise, the picture in bands (some printers take at most ~255 rows at once), feed, cut. */
export function escPos({ bits, bytesPerRow, height }: { bits: Uint8Array; bytesPerRow: number; height: number }, { cut = false, feed = 4 } = {}) {
  const parts: number[][] = [[0x1b, 0x40]];
  const band = 128;
  for (let y = 0; y < height; y += band) {
    const rows = Math.min(band, height - y);
    parts.push([0x1d, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, rows & 0xff, rows >> 8]);
    parts.push(Array.from(bits.subarray(y * bytesPerRow, (y + rows) * bytesPerRow)));
  }
  // Receipt rolls: feed past the tear bar. Sticker rolls: no feed (the printer stops at the label's gap).
  if (feed) parts.push([0x1b, 0x64, feed]);
  if (cut) parts.push([0x1d, 0x56, 0x01]); // partial cut (printers without a cutter ignore it)
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Services that Bluetooth LE receipt printers expose for writing (the common Chinese modules and others).
const PRINTER_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '0000fee7-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
];
type Characteristic = { properties: { write: boolean; writeWithoutResponse: boolean }; writeValueWithoutResponse?: (d: Uint8Array) => Promise<void>; writeValue: (d: Uint8Array) => Promise<void> };
type Device = { id?: string; name?: string; watchAdvertisements?: (o?: object) => Promise<void>; gatt?: { connected: boolean; connect: () => Promise<{ getPrimaryServices: () => Promise<{ getCharacteristics: () => Promise<Characteristic[]> }[]> }> } };
let printer: { device: Device; ch: Characteristic } | null = null;

/** Test hook: the end-to-end tests stand in for the printer and for opening RawBT. */
type TestHooks = { open?: (url: string) => void };
const hooks = () => (typeof window !== 'undefined' ? (window as unknown as { __thermalTest?: TestHooks }).__thermalTest : undefined) ?? {};

const DEVICE_KEY = 'ms_bt_printer';
type Bt = { requestDevice: (o: object) => Promise<Device>; getDevices?: () => Promise<Device[]> };

/**
 * The printer picked before, without the device list: Chrome remembers the permission and hands the
 * device back (getDevices). Where it cannot (older Chrome), or the printer is not around, null.
 */
async function rememberedPrinter(bt: Bt): Promise<Device | null> {
  let id: string | null = null;
  try { id = localStorage.getItem(DEVICE_KEY); } catch { /* private storage */ }
  if (!id || typeof bt.getDevices !== 'function') return null;
  const device = (await bt.getDevices().catch(() => [] as Device[])).find(d => d.id === id);
  if (!device) return null;
  // A device from getDevices may need to be seen advertising once before it can be connected.
  await Promise.race([device.watchAdvertisements?.().catch(() => undefined), new Promise(r => setTimeout(r, 1500))]);
  return device;
}

async function writable(device: Device) {
  const server = await device.gatt!.connect();
  for (const service of await server.getPrimaryServices().catch(() => [])) {
    for (const ch of await service.getCharacteristics().catch(() => [])) {
      if (ch.properties.writeWithoutResponse || ch.properties.write) return ch;
    }
  }
  throw new Error('PRINTER_NOT_WRITABLE');
}

async function connect(): Promise<{ device: Device; ch: Characteristic }> {
  if (printer?.device.gatt?.connected) return printer;
  const bt = (navigator as unknown as { bluetooth: Bt }).bluetooth;
  // The same printer as last time, straight away (this visit, or remembered by the phone's Chrome).
  for (const known of [printer?.device, await rememberedPrinter(bt)]) {
    if (!known) continue;
    try { printer = { device: known, ch: await writable(known) }; return printer; } catch { /* out of reach: pick again */ }
  }
  // Otherwise the phone shows its list of nearby devices and the shop picks the printer, once.
  const device = await bt.requestDevice({ acceptAllDevices: true, optionalServices: PRINTER_SERVICES });
  printer = { device, ch: await writable(device) };
  try { if (device.id) localStorage.setItem(DEVICE_KEY, device.id); } catch { /* private storage */ }
  return printer;
}

/** Forget the printer (another one is to be picked). */
export function forgetPrinter() {
  printer = null;
  try { localStorage.removeItem(DEVICE_KEY); } catch { /* private storage */ }
}

/** Straight to a Bluetooth LE printer, in small pieces (BLE takes ~20–180 bytes a write). */
export async function printBluetooth(data: Uint8Array) {
  const { ch } = await connect();
  const chunk = 180;
  for (let i = 0; i < data.length; i += chunk) {
    const piece = data.subarray(i, i + chunk);
    if (ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse) {
      await ch.writeValueWithoutResponse(piece);
      await new Promise(r => setTimeout(r, 12)); // let the printer's small buffer drain
    } else await ch.writeValue(piece);
  }
}

/** Through the RawBT app (Google Play: "RawBT"): it receives the ESC/POS bytes and sends them to the printer. */
export function printRawBt(data: Uint8Array) {
  let binary = '';
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  const url = `intent:base64,${btoa(binary)}#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;`;
  const open = hooks().open ?? ((u: string) => { location.href = u; });
  open(url);
}

/** Draw the paper and send it the chosen way. */
export async function printThermal(el: HTMLElement, paperMm: number, via: 'bluetooth' | 'rawbt', sticker = false) {
  const data = escPos(await rasterize(el, dotsFor(paperMm)), { cut: !sticker && paperMm >= 80, feed: sticker ? 0 : 4 });
  if (via === 'bluetooth') await printBluetooth(data); else printRawBt(data);
}

/** Messages for what can go wrong on the way to the printer. */
export function thermalError(e: unknown) {
  const name = (e as { name?: string })?.name, msg = String((e as { message?: string })?.message ?? e);
  if (name === 'NotFoundError' || /cancel/i.test(msg)) return ''; // the device list was closed
  if (msg === 'PRINTER_NOT_WRITABLE') return "Bu qurilmaga yozib bo'lmadi: printer Bluetooth LE'ni qo'llamasa, «RawBT ilovasi orqali» ni tanlang.";
  if (name === 'NetworkError') return "Printerga ulanib bo'lmadi: printer yoqilganini va yaqin turganini tekshiring.";
  if (name === 'SecurityError' || name === 'NotAllowedError') return "Bluetooth'ga ruxsat berilmadi. Telefon sozlamalarida brauzerga Bluetooth ruxsatini bering.";
  return "Chop etib bo'lmadi: " + msg;
}
