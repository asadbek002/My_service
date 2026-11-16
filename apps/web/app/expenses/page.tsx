'use client';

import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { useCurrentBranch, withBranch } from '../../lib/branches';
import { BranchPicker } from '../../components/branch-picker';
import { errorText } from '../../lib/errors';
import { dateTime, EXPENSE_CATEGORIES, money } from '../../lib/format';
import { can, invalidateBusiness, useDefaults, useMe } from '../../lib/queries';
import { AppShell } from '../../components/layout/app-shell';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { MoneyInput } from '../../components/ui/money-input';
import { Empty, ErrorBox, Loading, Notice } from '../../components/ui/feedback';
import { List, ListRow } from '../../components/list-row';
import { PeriodPicker } from '../../components/period-picker';
import { periodLabel, periodQuery, preset, type Period, type PeriodKey } from '../../lib/period';

type Expense = { id: string; category: string; amount: string; note: string; createdAt: string };
const label = (c: string) => EXPENSE_CATEGORIES[c] ?? c;

export default function Expenses() {
  const { data: me } = useMe();
  return (
    <AppShell title="Xarajatlar" narrow>
      <div className="space-y-4">
        {can(me, 'expenses.manage') && <ExpenseForm />}
        <ExpenseList />
      </div>
    </AppShell>
  );
}

/**
 * The expenses of a period (this month by default), filtered by category: each category chip shows
 * how much went on it, and the total is for what is shown.
 */
function ExpenseList() {
  const { branch } = useCurrentBranch();
  const [mode, setMode] = useState<PeriodKey>('month');
  const [range, setRange] = useState<Period>(() => preset('month'));
  const [category, setCategory] = useState('');
  const query = periodQuery(range);
  const { data, isLoading, error } = useQuery({
    queryKey: ['expenses', branch, range[0], range[1]],
    queryFn: () => api<Expense[]>(withBranch('/expenses' + (query ? '?' + query : ''), branch)),
  });
  const sum = (list: Expense[]) => list.reduce((s, e) => s + Number(e.amount), 0);
  // Categories present in the period, biggest first.
  const byCategory = Object.entries((data ?? []).reduce<Record<string, number>>((m, e) => { m[e.category] = (m[e.category] ?? 0) + Number(e.amount); return m; }, {}))
    .sort((a, b) => b[1] - a[1]);
  const shown = (data ?? []).filter(e => !category || e.category === category);
  return (
    <section className="space-y-3 rounded-lg border bg-white p-4" aria-labelledby="expense-list">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="expense-list" className="font-semibold">Xarajatlar ro&apos;yxati</h2>
        <p className="text-sm text-mute">{periodLabel(range)}</p>
      </div>
      <PeriodPicker mode={mode} value={range} onChange={(m, v) => { setMode(m); setRange(v); setCategory(''); }} />
      {error ? <ErrorBox>{errorText(error)}</ErrorBox> : isLoading || !data ? <Loading rows={4} /> : !data.length ? <Empty title="Bu davrda xarajat yo'q" /> : (<>
        <div role="group" aria-label="Turi bo'yicha" className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:px-0">
          <button type="button" className="chip" aria-pressed={!category} onClick={() => setCategory('')}>Hammasi · <span className="num font-mono">{money(sum(data))}</span></button>
          {byCategory.map(([c, total]) => (
            <button key={c} type="button" className="chip" aria-pressed={category === c} onClick={() => setCategory(category === c ? '' : c)}>{label(c)} · <span className="num font-mono">{money(total)}</span></button>
          ))}
        </div>
        <p className="flex items-baseline justify-between rounded-md bg-paper px-3 py-2 text-sm">
          <span>{category ? label(category) : 'Jami'} · {shown.length} ta</span>
          <span className="num font-mono font-semibold">{money(sum(shown))}</span>
        </p>
        <List>
          {shown.map(e => <ListRow key={e.id} title={label(e.category)} sub={`${dateTime(e.createdAt)} · ${e.note}`} right={money(e.amount)} />)}
        </List>
      </>)}
    </section>
  );
}

function ExpenseForm() {
  const qc = useQueryClient();
  const { data: defaults } = useDefaults();
  const categories = defaults?.expenseCategories ?? Object.keys(EXPENSE_CATEGORIES);
  const [category, setCategory] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [state, setState] = useState<{ ok?: string; error?: string }>({});
  const [busy, setBusy] = useState(false);
  const chosen = category || categories[0] || 'OTHER';
  // With several branches the expense is booked to one: the header's choice, else picked here.
  const current = useCurrentBranch();
  const [pickedBranch, setPickedBranch] = useState('');
  const branchId = pickedBranch || current.branch;
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !Number(amount) || note.trim().length < 3) return;
    if (current.multi && !branchId) { setState({ error: 'Qaysi filialning xarajati ekanini tanlang' }); return; }
    setBusy(true); setState({});
    try {
      await api('/expenses', { method: 'POST', body: JSON.stringify({ category: chosen, amount, note: note.trim(), ...(branchId ? { branchId } : {}) }) });
      // Ready for the next one straight away: clear the fields and put the cursor back on the amount.
      setAmount(''); setNote('');
      setState({ ok: `Yozildi: ${label(chosen)}` });
      document.getElementById('expense-amount')?.focus();
      await invalidateBusiness(qc);
    } catch (err) { setState({ error: errorText(err) }); } finally { setBusy(false); }
  }
  // The last result disappears as soon as the next expense is being typed.
  const edit = <T,>(set: (v: T) => void) => (v: T) => { set(v); if (state.ok || state.error) setState({}); };
  return (
    <form onSubmit={save} className="rounded-lg border bg-white p-4" noValidate aria-labelledby="expense-form">
      <h2 id="expense-form" className="mb-1 font-semibold">Xarajat yozish</h2>
      <p className="mb-2 text-xs text-mute">Qaysi turdagi xarajat:</p>
      <div role="group" aria-label="Yangi xarajat turi" className="no-scrollbar -mx-4 mb-3 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:px-0">
        {categories.map(c => (
          <button key={c} type="button" onClick={() => edit(setCategory)(c)} aria-pressed={chosen === c}
            className="chip">{label(c)}</button>
        ))}
      </div>
      {current.multi && <div className="mb-3"><BranchPicker value={branchId} onChange={setPickedBranch} /></div>}
      <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
        <MoneyInput id="expense-amount" value={amount} onChange={edit(setAmount)} aria-label="Summa" />
        <Input value={note} onChange={e => edit(setNote)(e.target.value)} placeholder="Izoh (masalan: oktyabr ijarasi)" enterKeyHint="done" />
      </div>
      <ErrorBox className="mt-3">{state.error}</ErrorBox><Notice className="mt-3">{state.ok}</Notice>
      <Button type="submit" className="mt-3 w-full sm:w-auto" disabled={busy || !Number(amount) || note.trim().length < 3}>{busy ? 'Saqlanmoqda…' : 'Saqlash'}</Button>
    </form>
  );
}
