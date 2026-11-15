import { Flame, Truck } from 'lucide-react';
import { COURIERS, dateTime, daysSince, deviceName, fullName, money } from '../lib/format';
import type { Order as OrderRow } from '../lib/queries';

const urgentOpen = (o: OrderRow) => !!o.urgent && ['RECEIVED', 'IN_REPAIR', 'READY'].includes(o.status);
import { paidOf, type Order } from '../lib/queries';
import { cn } from '../lib/utils';
import { useCurrentBranch } from '../lib/branches';
import { StatusBadge } from './ui/status-badge';
import { LATE_AFTER, Ruler, rulerKind } from './ui/ruler';
import { ItemLink } from './item-link';

const COLS = 'grid-cols-[9.5rem_minmax(0,1fr)_11rem_7rem_7.5rem_7rem]';

/** Desktop orders table: number, device and customer, days in the shop, stamp, total, what is still owed. */
export function OrderTable({ orders }: { orders: Order[] }) {
  const { multi, branch } = useCurrentBranch();
  const showBranch = multi && !branch;
  return (
    <div className="overflow-hidden rounded-2xl border bg-white">
      <div className={cn('grid border-b text-xs font-medium text-mute', COLS)}>
        <span className="px-4 py-3">Raqam</span><span className="px-3 py-3">Qurilma, mijoz</span><span className="px-3 py-3">Ustaxonada</span>
        <span className="px-3 py-3">Holat</span><span className="px-3 py-3 text-right">Jami</span><span className="px-4 py-3 text-right">Qoldiq</span>
      </div>
      <ul>
        {orders.map(o => {
          const paid = paidOf(o.payments);
          const balance = Number(o.total) - paid;
          const owed = balance > 0 && o.status !== 'CANCELLED' && (paid > 0 || o.status === 'DELIVERED');
          const kind = rulerKind(o.status);
          const days = daysSince(o.createdAt);
          const late = kind === 'tayyor' && days > LATE_AFTER;
          return (
            <li key={o.id} className="border-b border-paper last:border-0">
              <ItemLink href={`/orders/${o.id}`} className={cn('grid min-h-[3.75rem] items-center transition-colors', urgentOpen(o) ? 'border-l-4 border-l-red-600 bg-red-50 hover:bg-red-100/70' : 'hover:bg-[#F3F7F6]', COLS)}>
                <span className="num px-4 font-mono text-xs">{o.number}</span>
                <span className="min-w-0 px-3">
                  <span className="flex items-center gap-1.5 truncate text-sm font-semibold">
                    {urgentOpen(o) && <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-red-600 px-1 py-px text-[10px] font-bold uppercase text-white"><Flame className="h-3 w-3" />Shoshilinch</span>}
                    {o.intake === 'POST' && <span className="inline-flex shrink-0 items-center gap-0.5 rounded border px-1 py-px text-[10px] font-semibold text-ink/80" title={o.courier ? COURIERS[o.courier] : 'Pochta'}><Truck className="h-3 w-3" />Pochta</span>}
                    <span className="truncate">{deviceName(o.device)}</span>
                  </span>
                  <span className="block truncate text-xs text-mute">{fullName(o.customer)} · {o.complaint}{showBranch && o.branch ? ' · ' + o.branch.name : ''}</span>
                </span>
                <span className="flex items-end gap-2 px-3">
                  {kind ? <>
                    <Ruler days={days} kind={kind} />
                    <span className={cn('num font-mono text-[11px] font-semibold leading-none', late ? 'text-st-kutish-ink' : 'text-mute')}>{days} kun</span>
                  </> : <span className="text-xs text-mute">{dateTime(o.createdAt)}</span>}
                </span>
                <span className="px-3"><StatusBadge status={o.status} late={late} /></span>
                <span className="num px-3 text-right font-mono text-[13px]">{Number(o.total) > 0 ? money(o.total) : '—'}</span>
                <span className={cn('num px-4 text-right font-mono text-[13px] font-semibold', owed && 'text-amber-700')}>{owed ? money(balance) : ''}</span>
              </ItemLink>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
