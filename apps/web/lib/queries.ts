import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, fetchMe } from './api';
import { useCurrentBranch, withBranch } from './branches';

export type Payment = { id: string; kind: 'PAYMENT' | 'REFUND'; amount: string; method: string; reason?: string | null; originalPaymentId?: string | null; actorId?: string | null; createdAt: string };
export type Device = { id: string; category: string; brand: string; model: string };
export type Customer = { id: string; firstName: string; lastName?: string | null; phone: string; telegramUsername?: string | null; telegramChatId?: string | null; notificationPreference?: string; devices?: Device[] };
export type Order = {
  id: string; number: string; status: string; createdAt: string;
  complaint: string; accessories: string[];
  labor: string; partsTotal: string; total: string;
  customer: Customer; device: Device;
  payments: Pick<Payment, 'kind' | 'amount'>[];
  parentOrderId?: string | null;
  branchId?: string; branch?: { id?: string; name: string };
  /** Urgent (red, first in lists); how it came in: WALK_IN or POST (courier) with its details. */
  urgent?: boolean; intake?: 'WALK_IN' | 'POST';
  courier?: string | null; inboundTracking?: string | null; shipAddress?: string | null;
  returnCourier?: string | null; returnTracking?: string | null;
};
export type OrderDetail = Omit<Order, 'payments'> & {
  payments: Payment[];
  history: { id: string; fromStatus?: string | null; toStatus: string; actorId?: string | null; comment?: string | null; createdAt: string }[];
  warranty?: { id: string; startDate: string; endDate: string; terms?: string | null } | null;
  actorNames: Record<string, string>;
  totalPaid: string; balance: string;
};
export type Me = { id: string; firstName: string; lastName?: string | null; login: string; organizationId: string; mustChangePassword: boolean; permissions: string[]; role: 'OWNER' | 'STAFF' | null; roles: string[]; support?: boolean; blocked?: { at: string; reason: string | null } | null;
  subscription?: { status: string; expiresAt: string; graceUntil: string | null } | null };
export type Staff = { id: string; login: string; firstName: string; lastName?: string | null; phone: string; email?: string | null; status: string; mustChangePassword: boolean; createdAt: string; roles: { role: { name: string; systemKey?: string | null } }[]; branches?: { branchId: string }[] };
export type Dashboard = {
  statuses: { status: string; count: number }[]; todayReceived: number;
  recent: (Pick<Order, 'id' | 'number' | 'status' | 'total' | 'createdAt'> & { customer: { firstName: string; phone: string }; device: { brand: string; model: string } })[];
  todayCash: string; monthCash: string; debt: string; revenueByDay: { day: string; revenue: string }[];
};
export type Defaults = { warrantyTerms: string; expenseCategories: string[]; receiptWidth: 58 | 80; intakePhotos: boolean };

/** What was paid on an order: payments minus refunds. */
export function paidOf(payments: Pick<Payment, 'kind' | 'amount'>[]) {
  return payments.reduce((s, p) => s + (p.kind === 'REFUND' ? -1 : 1) * Number(p.amount), 0);
}
export const can = (me: Me | undefined, permission: string) => !!me?.permissions.includes(permission);

/** Service name and logo for the header (Settings → Logotip). */
export const useBranding = (enabled = true) => useQuery({ queryKey: ['branding'], queryFn: () => api<{ name: string; logo: string | null }>('/settings/branding'), staleTime: 300_000, enabled });
// Who is signed in changes only by signing in or out (both clear the cache) or a password change
// (the page reloads), so one fetch a minute is plenty: it used to be asked on every page.
export const useMe = () => useQuery({ queryKey: ['me'], queryFn: () => fetchMe<Me>(), staleTime: 60_000 });
export function useOrders(status = '', enabled = true) {
  const { branch } = useCurrentBranch();
  return useQuery({ queryKey: ['orders', 'list', status, branch], queryFn: () => api<Order[]>(withBranch('/orders' + (status ? '?status=' + status : ''), branch)), enabled });
}
// Fresh for a few seconds: a row touched in a list has already started it (components/item-link), and
// opening the page should not ask again. Changes invalidate it as before.
export const useOrder = (id: string) => useQuery({ queryKey: ['orders', id], queryFn: () => api<OrderDetail>('/orders/' + id), enabled: !!id, staleTime: 10_000 });
/** The order's parts and photos: started together with the order on its page, not after it. */
export const orderPartsQuery = (orderId: string) => ({ queryKey: ['parts', 'order', orderId], queryFn: () => api<{ items: unknown[] }>('/parts?orderId=' + orderId), staleTime: 10_000 });
export const orderPhotosQuery = (orderId: string) => ({ queryKey: ['photos', orderId], queryFn: () => api<unknown[]>(`/orders/${orderId}/photos`), staleTime: 10_000 });
export function useDashboard(enabled = true) {
  const { branch } = useCurrentBranch();
  return useQuery({ queryKey: ['dashboard', branch], queryFn: () => api<Dashboard>(withBranch('/reports/dashboard', branch)), enabled });
}
export const useDefaults = () => useQuery({ queryKey: ['defaults'], queryFn: () => api<Defaults>('/settings/defaults'), staleTime: 300_000 });
export const useStaff = () => useQuery({ queryKey: ['staff'], queryFn: () => api<Staff[]>('/staff') });
export const usePaymentMethods = () => useQuery({ queryKey: ['payment-methods'], queryFn: () => api<{ key: string; label: string }[]>('/settings/payment-methods'), staleTime: 300_000 });

/** Every screen that shows money or order state; refreshed after any change to them. */
const BUSINESS_KEYS = ['branches', 'orders', 'dashboard', 'customers', 'payments', 'finance', 'expenses', 'parts', 'warranties', 'notifications', 'search'];
export function invalidateBusiness(qc: ReturnType<typeof useQueryClient>) {
  return Promise.all(BUSINESS_KEYS.map(key => qc.invalidateQueries({ queryKey: [key] })));
}

/** Mutation that refreshes every order and money view afterwards. */
export function useOrderMutation<V, R = unknown>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => invalidateBusiness(qc),
  });
}
export const post = (path: string, body: unknown, method = 'POST') => api(path, { method, body: JSON.stringify(body) });
