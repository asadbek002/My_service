'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ChevronLeft, Printer } from 'lucide-react';
import { toPng } from 'html-to-image';
import { errorText } from '../../../../lib/errors';
import { dateTime, fullName, phone } from '../../../../lib/format';
import { useOrder } from '../../../../lib/queries';
import { nativePrintImage } from '../../../../lib/native';
import { cn } from '../../../../lib/utils';

/**
 * A device label: a small piece of paper stuck on the back of the device taken in, so the shop knows
 * whose it is and what is wrong with it. Only what the shop needs: the order number, the customer's
 * name and phone, the fault, the device and the date. Thermal roll (58/80 mm, as long as it needs) or
 * a fixed-size sticker (58×40, 40×30 mm); the choice is remembered on this device.
 */
const SIZES = [
  { key: '58', label: '58 mm', w: 58, h: 0 },
  { key: '80', label: '80 mm', w: 80, h: 0 },
  { key: '58x40', label: 'Stiker 58×40', w: 58, h: 40 },
  { key: '40x30', label: 'Stiker 40×30', w: 40, h: 30 },
] as const;
type SizeKey = (typeof SIZES)[number]['key'];
const SIZE_KEY = 'ms_label_size';

export default function Page() {
  return <Suspense><DeviceLabel /></Suspense>;
}

function DeviceLabel() {
  const { id } = useParams<{ id: string }>();
  const { data: order, error } = useOrder(id);
  const [sizeKey, setSizeKey] = useState<SizeKey>('58');
  useEffect(() => {
    try { const saved = localStorage.getItem(SIZE_KEY); if (SIZES.some(s => s.key === saved)) setSizeKey(saved as SizeKey); } catch { /* private storage */ }
  }, []);
  const choose = (k: SizeKey) => { setSizeKey(k); try { localStorage.setItem(SIZE_KEY, k); } catch { /* private storage */ } };
  const size = SIZES.find(s => s.key === sizeKey)!;
  useEffect(() => { document.title = order ? order.number + ' · yorliq' : 'Yorliq'; }, [order]);
  const paperRef = useRef<HTMLDivElement>(null);
  const [printError, setPrintError] = useState('');

  async function print() {
    setPrintError('');
    try {
      // The iPhone app has no window.print: iOS's printer dialog gets the label as a picture.
      const handled = paperRef.current && await nativePrintImage(await toPng(paperRef.current, { pixelRatio: 3, backgroundColor: '#ffffff', cacheBust: true }), (order?.number ?? 'Yorliq'));
      if (!handled) window.print();
    } catch (e) { setPrintError(errorText(e)); }
  }

  return (
    <div className="min-h-[100dvh] bg-[#EDEDEA] print:bg-white">
      <style>{`@page { size: ${size.w}mm ${size.h ? size.h + 'mm' : 'auto'}; margin: 0; } @media print { .no-print { display: none !important; } }`}</style>
      <div className="no-print sticky top-0 z-10 border-b bg-white pt-[env(safe-area-inset-top)]">
        <div className="mx-auto flex h-14 max-w-lg items-center gap-2 px-4">
          <Link href={`/orders/${id}`} className="-ml-2 rounded-md p-2 hover:bg-black/[0.04]" aria-label="Orqaga"><ChevronLeft className="h-5 w-5" /></Link>
          <p className="min-w-0 flex-1 truncate font-semibold">Qurilma yorlig&apos;i</p>
          <button onClick={() => void print()} disabled={!order} className="inline-flex h-9 items-center gap-1.5 rounded-md bg-ink px-3 text-sm font-semibold text-white disabled:opacity-50">
            <Printer className="h-4 w-4" /> Chop etish
          </button>
        </div>
      </div>

      <div className="no-print mx-auto mt-4 max-w-lg space-y-2 px-4">
        <div className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:px-0" role="radiogroup" aria-label="Yorliq o'lchami">
          {SIZES.map(s => <button key={s.key} type="button" role="radio" aria-checked={sizeKey === s.key} className="chip" onClick={() => choose(s.key)}>{s.label}</button>)}
        </div>
        <p className="text-xs text-mute">Qurilmaning orqasiga yopishtirish uchun. Mijozga beriladigan chek — «Chek chiqarish» da.</p>
        {printError && <p role="alert" className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">{printError}</p>}
      </div>

      {error && <p className="no-print mx-auto mt-6 max-w-sm rounded-md bg-red-50 p-3 text-sm text-red-700">{errorText(error)}</p>}
      {order && (
        <div className="flex justify-center px-2 py-6 print:block print:p-0">
          <div ref={paperRef} translate="no" data-no-i18n data-testid="device-label"
            className="overflow-hidden bg-white shadow-sm print:shadow-none"
            style={{ width: size.w + 'mm', ...(size.h ? { height: size.h + 'mm' } : {}) }}>
            <LabelBody order={order} tiny={size.w <= 40} narrow={size.w <= 58} fixed={!!size.h} />
          </div>
        </div>
      )}
    </div>
  );
}

type LabelOrder = NonNullable<ReturnType<typeof useOrder>['data']>;

function LabelBody({ order, tiny, narrow, fixed }: { order: LabelOrder; tiny: boolean; narrow: boolean; fixed: boolean }) {
  const name = fullName(order.customer);
  // Block layout (no flex): with fixed sticker heights, clamped lines must not spill over each other.
  // The order number stays on one line; what does not fit a sticker is cut, most important first.
  const big = tiny ? 'text-[11px]' : narrow ? 'text-[15px]' : 'text-[19px]';
  const mid = tiny ? 'text-[9.5px]' : narrow ? 'text-[12px]' : 'text-[15px]';
  return (
    <div className={cn('h-full overflow-hidden font-mono leading-[1.25] text-black',
      tiny ? 'p-[1.5mm] text-[8px]' : narrow ? 'p-[2mm] text-[10px]' : 'p-[3mm] text-[12px]')}>
      <p className={cn('whitespace-nowrap font-bold tracking-tight', big)}>{order.number}</p>
      <p className="border-b border-black pb-[0.6mm]">{dateTime(order.createdAt)}</p>
      <p className={cn('mt-[0.8mm] font-bold', mid, fixed ? 'truncate' : '[overflow-wrap:anywhere]')}>{name}</p>
      <p className={cn('whitespace-nowrap font-bold', mid)}>{phone(order.customer.phone)}</p>
      {!tiny && <p className={cn(fixed ? 'truncate' : '[overflow-wrap:anywhere]')}>{order.device.brand} {order.device.model}</p>}
      <p className={cn('[overflow-wrap:anywhere]', fixed && (tiny ? 'line-clamp-2' : 'line-clamp-2'))}><b>Nosozlik:</b> {order.complaint}</p>
      {!fixed && order.accessories.length > 0 && <p className="[overflow-wrap:anywhere]"><b>Komplekt:</b> {order.accessories.join(', ')}</p>}
    </div>
  );
}
