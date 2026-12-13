'use client';

import { useEffect, useState, type RefObject } from 'react';
import { Bluetooth, Printer, Smartphone, X } from 'lucide-react';
import { toPng } from 'html-to-image';
import { inIosApp, nativePrintImage } from '../lib/native';
import { forgetPrinter, hasWebBluetooth, isAndroid, isIos, printThermal, savedPrintVia, savePrintVia, thermalError, type PrintVia } from '../lib/thermal';
import { errorText } from '../lib/errors';

const VIA_LABEL: Record<PrintVia, string> = { bluetooth: 'Bluetooth printer', rawbt: 'RawBT ilovasi', system: 'Tizim oynasi' };

/**
 * "Chop etish" for a receipt or a label. A computer: the browser's print dialog. The iPhone app: iOS's.
 * An Android phone, where a thermal printer is usually paired over Bluetooth and the print dialog cannot
 * reach it: straight to the printer (Bluetooth LE), through the RawBT app (classic Bluetooth), or the
 * system dialog; asked once, then remembered (and changeable under the button).
 */
export function PrintButton({ paperRef, paperMm, name, disabled, sticker = false }: { paperRef: RefObject<HTMLDivElement | null>; paperMm: number; name: string; disabled?: boolean; sticker?: boolean }) {
  const [phone, setPhone] = useState(false);
  const [via, setVia] = useState<PrintVia | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [state, setState] = useState<{ busy?: boolean; ok?: string; error?: string }>({});
  // Android, or any browser that can reach Bluetooth (e.g. Bluefy on an iPhone, where Safari cannot).
  const [android, setAndroid] = useState(false);
  useEffect(() => {
    const a = isAndroid();
    // Computers keep the print dialog (USB and network printers).
    setAndroid(a); setPhone((a || (isIos() && hasWebBluetooth())) && !inIosApp());
    const saved = savedPrintVia();
    setVia(saved === 'rawbt' && !a ? null : saved);
  }, []);

  async function run(how: PrintVia | 'auto') {
    setChoosing(false);
    const el = paperRef.current;
    if (!el) return;
    setState({ busy: true });
    try {
      if (how === 'auto') {
        // The iPhone app has no window.print: iOS's printer dialog gets the paper as a picture.
        if (!await nativePrintImage(await toPng(el, { pixelRatio: 3, backgroundColor: '#ffffff', cacheBust: true }), name)) window.print();
        setState({}); return;
      }
      if (how === 'system') { window.print(); setState({}); return; }
      await printThermal(el, paperMm, how, sticker);
      setState({ ok: how === 'rawbt' ? 'RawBT ilovasiga yuborildi' : 'Printerga yuborildi' });
    } catch (e) {
      const msg = how === 'auto' || how === 'system' ? errorText(e) : thermalError(e);
      setState(msg ? { error: msg } : {});
    }
  }
  function choose(v: PrintVia) { savePrintVia(v); setVia(v); void run(v); }
  const onClick = () => { if (!phone) void run('auto'); else if (via) void run(via); else setChoosing(true); };

  return (
    <>
      <button onClick={onClick} disabled={disabled || state.busy} className="inline-flex h-9 items-center gap-1.5 rounded-md bg-ink px-3 text-sm font-semibold text-white disabled:opacity-50">
        <Printer className="h-4 w-4" /> {state.busy ? 'Yuborilmoqda…' : 'Chop etish'}
      </button>

      {/* Which printer this phone uses, and how to change it. Fixed under the header, out of the paper. */}
      {phone && (via || state.ok || state.error) && (
        <div className="no-print fixed inset-x-0 bottom-0 z-20 border-t bg-white px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] text-sm shadow-[0_-4px_12px_rgba(0,0,0,0.06)]">
          {state.error && <p role="alert" className="mb-2 rounded-md bg-amber-50 p-2 text-amber-900">{state.error}</p>}
          {state.ok && <p role="status" className="mb-2 rounded-md bg-emerald-50 p-2 text-emerald-800">{state.ok}</p>}
          <p className="flex items-center justify-between gap-2 text-mute">
            <span>Printer: <b className="text-ink">{via ? VIA_LABEL[via] : '—'}</b></span>
            <button type="button" className="font-semibold text-ink underline" onClick={() => { forgetPrinter(); setChoosing(true); }}>O&apos;zgartirish</button>
          </p>
        </div>
      )}

      {choosing && (
        <div className="no-print fixed inset-0 z-50 flex items-end bg-black/40 sm:items-center sm:justify-center" onClick={() => setChoosing(false)}>
          <div role="dialog" aria-modal="true" aria-label="Qaysi printer" className="w-full rounded-t-2xl bg-white p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:max-w-sm sm:rounded-2xl" onClick={e => e.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold">Qaysi printerga chiqaramiz?</h2>
              <button type="button" aria-label="Yopish" onClick={() => setChoosing(false)} className="rounded-md p-1 hover:bg-black/[0.05]"><X className="h-5 w-5" /></button>
            </div>
            <div className="grid gap-2">
              {hasWebBluetooth() && (
                <button type="button" onClick={() => choose('bluetooth')} className="flex items-start gap-3 rounded-xl border p-3 text-left hover:border-ink/40">
                  <Bluetooth className="mt-0.5 h-5 w-5 shrink-0" />
                  <span><b className="block">Bluetooth printer</b><span className="text-xs text-mute">Telefonga ulangan termoprinterga to&apos;g&apos;ridan-to&apos;g&apos;ri. Ro&apos;yxatdan printeringizni tanlaysiz.</span></span>
                </button>
              )}
              {android && (
                <button type="button" onClick={() => choose('rawbt')} className="flex items-start gap-3 rounded-xl border p-3 text-left hover:border-ink/40">
                  <Smartphone className="mt-0.5 h-5 w-5 shrink-0" />
                  <span><b className="block">RawBT ilovasi orqali</b><span className="text-xs text-mute">Har qanday Bluetooth termoprinter uchun. Play Market&apos;dan bepul «RawBT» ni o&apos;rnatib, unda printeringizni bir marta tanlang.</span></span>
                </button>
              )}
              <button type="button" onClick={() => choose('system')} className="flex items-start gap-3 rounded-xl border p-3 text-left hover:border-ink/40">
                <Printer className="mt-0.5 h-5 w-5 shrink-0" />
                <span><b className="block">Tizim oynasi</b><span className="text-xs text-mute">Wi-Fi printer yoki PDF ga saqlash uchun.</span></span>
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
