'use client';
import Link from 'next/link';
import type { ComponentProps } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { orderPartsQuery, orderPhotosQuery } from '../lib/queries';

/**
 * A row of a list that opens an order or a customer. Next.js would fetch every visible row's page in
 * advance (dozens of requests on a slow mobile line, crowding out the ones the user waits for); instead
 * the row's data starts loading the moment a finger touches it, alongside the page itself, so the
 * screen opens one round trip sooner.
 */
export function ItemLink({ href, onPointerDown, onKeyDown, ...props }: ComponentProps<typeof Link> & { href: string }) {
  const qc = useQueryClient();
  function warm() {
    const [, kind, id, rest] = href.split(/[/?#]/);
    if (!id || rest) return;
    // The same keys and requests as the pages use (lib/queries useOrder, customers/[id]).
    if (kind === 'orders') {
      // The order with its parts and photos: everything its page shows, in one round trip.
      void qc.prefetchQuery({ queryKey: ['orders', id], queryFn: () => api('/orders/' + id), staleTime: 10_000 });
      void qc.prefetchQuery(orderPartsQuery(id)); void qc.prefetchQuery(orderPhotosQuery(id));
    }
    else if (kind === 'customers') void qc.prefetchQuery({ queryKey: ['customers', id], queryFn: () => api('/customers/' + id), staleTime: 10_000 });
  }
  return (
    <Link href={href} prefetch={false} {...props}
      onPointerDown={e => { warm(); onPointerDown?.(e); }}
      onKeyDown={e => { if (e.key === 'Enter') warm(); onKeyDown?.(e); }} />
  );
}
