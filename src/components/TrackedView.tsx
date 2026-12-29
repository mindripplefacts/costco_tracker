import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  EyeOff,
  Pencil,
  RotateCcw,
  Trash2,
  TrendingDown,
  X,
} from 'lucide-react';
import type { TrackedItemStatus } from '@core/types';
import type { EnrichedTrackedItem } from '../lib/api';

type FilterTab = 'all' | 'drops' | 'active' | 'claimed' | 'expired';

interface TrackedViewProps {
  signedIn: boolean;
  loading: boolean;
  error: string | null;
  items: EnrichedTrackedItem[];
  busyId: string | null;
  onSignIn: () => void;
  onAddReceipt: () => void;
  onRetry: () => void;
  onStatusChange: (item: EnrichedTrackedItem, status: Extract<TrackedItemStatus, 'claimed' | 'dismissed' | 'tracking'>) => Promise<void>;
  onEditItem: (
    item: EnrichedTrackedItem,
    patch: { name: string; qty: number; unitPricePaid: number; instantSavingsPerUnit: number }
  ) => Promise<string | null>;
  onDeleteItem: (item: EnrichedTrackedItem) => Promise<void>;
}

function StatusBadge({ item }: { item: EnrichedTrackedItem }) {
  if (item.status === 'drop_found') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-semibold px-2.5 py-0.5">
        <TrendingDown className="w-3 h-3" />
        Save ${item.potentialSavings.toFixed(2)}
      </span>
    );
  }
  if (item.status === 'claimed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-sky-100 text-sky-800 text-[11px] font-semibold px-2.5 py-0.5">
        <CheckCircle2 className="w-3 h-3" />
        Claimed
      </span>
    );
  }
  if (item.status === 'dismissed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-slate-200 text-slate-700 text-[11px] font-medium px-2.5 py-0.5">
        <EyeOff className="w-3 h-3" />
        Dismissed
      </span>
    );
  }
  if (item.status === 'expired') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 text-slate-500 text-[11px] font-medium px-2.5 py-0.5">
        Expired
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 text-amber-800 text-[11px] font-medium px-2.5 py-0.5">
      <Clock className="w-3 h-3" />
      Watching
    </span>
  );
}

export const TrackedView: React.FC<TrackedViewProps> = ({
  signedIn,
  loading,
  error,
  items,
  busyId,
  onSignIn,
  onAddReceipt,
  onRetry,
  onStatusChange,
  onEditItem,
  onDeleteItem,
}) => {
  const [filter, setFilter] = useState<FilterTab>('all');
  const [groupByReceipt, setGroupByReceipt] = useState(true);
  const [expandedGuideId, setExpandedGuideId] = useState<string | null>(null);
  const [editing, setEditing] = useState<EnrichedTrackedItem | null>(null);
  const [editName, setEditName] = useState('');
  const [editQty, setEditQty] = useState('1');
  const [editPrice, setEditPrice] = useState('');
  const [editSavings, setEditSavings] = useState('0');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  React.useEffect(() => {
    if (!editing) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !savingEdit) setEditing(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editing, savingEdit]);

  const summary = useMemo(() => {
    let drops = 0;
    let watching = 0;
    let claimed = 0;
    let totalSavings = 0;
    for (const it of items) {
      if (it.status === 'drop_found') {
        drops += 1;
        totalSavings += it.potentialSavings || 0;
      } else if (it.status === 'tracking') {
        watching += 1;
      } else if (it.status === 'claimed') {
        claimed += 1;
      }
    }
    return { drops, watching, claimed, totalSavings };
  }, [items]);

  const filtered = useMemo(() => {
    return items.filter((it) => {
      if (filter === 'drops') return it.status === 'drop_found';
      if (filter === 'active') return it.status === 'tracking' || it.status === 'drop_found';
      if (filter === 'claimed') return it.status === 'claimed';
      if (filter === 'expired') return it.status === 'expired' || it.status === 'dismissed';
      return true;
    });
  }, [items, filter]);

  const grouped = useMemo(() => {
    if (!groupByReceipt) return null;
    const map = new Map<string, { key: string; purchaseDate: string; channel: string; warehouseId: string | null; items: EnrichedTrackedItem[] }>();
    for (const it of filtered) {
      const key = it.receiptId || `${it.purchaseDate}_${it.channel}_${it.warehouseId || 'online'}`;
      if (!map.has(key)) {
        map.set(key, {
          key,
          purchaseDate: it.purchaseDate,
          channel: it.channel,
          warehouseId: it.warehouseId,
          items: [],
        });
      }
      map.get(key)!.items.push(it);
    }
    return [...map.values()].sort((a, b) => b.purchaseDate.localeCompare(a.purchaseDate));
  }, [filtered, groupByReceipt]);

  const openEdit = (it: EnrichedTrackedItem) => {
    setEditing(it);
    setEditName(it.name);
    setEditQty(String(it.qty));
    setEditPrice(String(it.unitPricePaid));
    setEditSavings(String(it.instantSavingsPerUnit));
    setEditError(null);
  };

  const submitEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const name = editName.trim();
    const qty = Number(editQty);
    const unitPricePaid = Number(editPrice);
    const instantSavingsPerUnit = Number(editSavings || '0');
    if (!name) {
      setEditError('Item name is required.');
      return;
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
      setEditError('Quantity must be a whole number from 1 to 99.');
      return;
    }
    if (!Number.isFinite(unitPricePaid) || unitPricePaid <= 0 || unitPricePaid > 25000) {
      setEditError('Price paid must be between $0.01 and $25,000.');
      return;
    }
    if (!Number.isFinite(instantSavingsPerUnit) || instantSavingsPerUnit < 0 || instantSavingsPerUnit > unitPricePaid) {
      setEditError('Instant savings must be between 0 and price paid.');
      return;
    }
    setSavingEdit(true);
    setEditError(null);
    const errMsg = await onEditItem(editing, { name, qty, unitPricePaid, instantSavingsPerUnit });
    setSavingEdit(false);
    if (!errMsg) setEditing(null);
    else setEditError(errMsg);
  };

  const renderCard = (it: EnrichedTrackedItem) => {
    const isBusy = busyId === it.id;
    const guideOpen = expandedGuideId === it.id;
    const windowClosed = typeof it.daysLeft === 'number' && it.daysLeft < 0;
    const canEditPricing = it.status !== 'claimed' && it.status !== 'expired' && !windowClosed;
    const daysText =
      typeof it.daysLeft === 'number'
        ? it.daysLeft < 0
          ? 'Window ended'
          : it.daysLeft === 0
            ? 'Last day'
            : `${it.daysLeft}d left`
        : null;
    const promoEndDisplay = it.promoEnd
      ? /^\d{4}-\d{2}-\d{2}/.test(it.promoEnd)
        ? it.promoEnd.slice(0, 10)
        : it.promoEnd
      : null;

    return (
      <article
        key={it.id}
        className={`rounded-2xl border bg-white p-3.5 shadow-xs space-y-2.5 ${
          it.status === 'drop_found'
            ? it.isUrgent
              ? 'border-amber-300'
              : 'border-emerald-300'
            : 'border-slate-200'
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-semibold text-slate-900 text-sm leading-snug">{it.name}</span>
              <StatusBadge item={it} />
              {it.isUrgent && daysText && (
                <span className="rounded-full bg-amber-100 text-amber-900 text-[11px] font-semibold px-2 py-0.5">
                  Urgent · {daysText}
                </span>
              )}
            </div>
            <div className="text-xs text-slate-600 flex flex-wrap gap-x-3 gap-y-0.5">
              <span className="font-mono">#{it.itemNumber}</span>
              {!groupByReceipt && (
                <span>{it.channel === 'online' ? 'Costco.com' : `Whse #${it.warehouseId || '?'}`}</span>
              )}
              <span>
                Paid <strong>${it.netUnitPricePaid.toFixed(2)}</strong>
                {it.qty > 1 ? ` × ${it.qty}` : ''}
                {it.instantSavingsPerUnit > 0 ? ` (after $${it.instantSavingsPerUnit.toFixed(2)} off)` : ''}
              </span>
              <span>
                {windowClosed ? 'Ended' : 'Claim by'} <strong>{it.claimDeadline || it.eligibleUntil}</strong>
                {daysText && !it.isUrgent ? ` (${daysText})` : ''}
              </span>
            </div>
            <div className="text-xs font-medium flex flex-wrap gap-x-3 gap-y-0.5">
              <span className={it.status === 'drop_found' ? 'text-emerald-700' : 'text-slate-600'}>
                {it.latestPrice !== null
                  ? `Latest check: $${it.latestPrice.toFixed(2)}${
                      it.lastCheckedAt ? ` (${it.lastCheckedAt.slice(0, 10)})` : ''
                    }`
                  : 'Queued for automated daily price check'}
              </span>
              {it.promoText && (
                <span className="text-emerald-700">
                  Promo: {it.promoText}
                  {promoEndDisplay ? ` (ends ${promoEndDisplay})` : ''}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            disabled={isBusy}
            aria-label={`Remove ${it.name}`}
            onClick={() => onDeleteItem(it)}
            className="w-[44px] h-[44px] -m-1.5 flex items-center justify-center text-slate-400 hover:text-rose-600 rounded-lg shrink-0 disabled:opacity-40"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>

        {/* Action bar — all controls >=44px for iPhone / Pixel / iPad */}
        <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100">
          {it.status === 'drop_found' && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onStatusChange(it, 'claimed')}
              className="min-h-[44px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              Mark claimed
            </button>
          )}
          {(it.status === 'tracking' || it.status === 'drop_found') && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onStatusChange(it, 'dismissed')}
              className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <EyeOff className="w-3.5 h-3.5" />
              Dismiss
            </button>
          )}
          {(it.status === 'claimed' || it.status === 'dismissed') && !windowClosed && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onStatusChange(it, 'tracking')}
              className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Restore
            </button>
          )}
          {canEditPricing && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => openEdit(it)}
              className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Pencil className="w-3.5 h-3.5" />
              Edit
            </button>
          )}
          {it.claimInstructions && (
            <button
              type="button"
              onClick={() => setExpandedGuideId(guideOpen ? null : it.id)}
              aria-expanded={guideOpen}
              className="min-h-[44px] px-2.5 ml-auto text-xs font-semibold text-emerald-700 inline-flex items-center gap-1 hover:underline"
            >
              Claim guide
              {guideOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          )}
        </div>

        {guideOpen && it.claimInstructions && (
          <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 text-xs text-slate-700 leading-relaxed">
            {it.claimInstructions}
          </div>
        )}
      </article>
    );
  };

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-bold text-slate-900">Your tracked items</h2>
        <button
          type="button"
          onClick={onAddReceipt}
          className="min-h-[44px] px-2 text-sm font-semibold text-emerald-700 hover:underline"
        >
          + Add receipt
        </button>
      </div>

      {!signedIn ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center space-y-3">
          <p className="text-sm text-slate-600">Sign in with Google to view your saved receipts and 30-day items.</p>
          <button
            type="button"
            onClick={onSignIn}
            className="min-h-[44px] px-5 rounded-xl bg-emerald-600 text-white text-sm font-semibold"
          >
            Sign in with Google
          </button>
        </div>
      ) : loading ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
          Loading your tracked items…
        </div>
      ) : error ? (
        <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 space-y-2">
          <p>{error}</p>
          <button type="button" onClick={onRetry} className="min-h-[44px] font-semibold underline">
            Retry
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
          No items tracked yet. Add a receipt to start watching 30-day price drops.
        </div>
      ) : (
        <>
          {/* Summary KPI strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-3">
              <div className="text-[11px] font-medium text-emerald-800">Est. savings</div>
              <div className="text-lg font-bold text-emerald-900">${summary.totalSavings.toFixed(2)}</div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-3">
              <div className="text-[11px] font-medium text-slate-500">Drops found</div>
              <div className="text-lg font-bold text-slate-900">{summary.drops}</div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-3">
              <div className="text-[11px] font-medium text-slate-500">Watching</div>
              <div className="text-lg font-bold text-slate-900">{summary.watching}</div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-3">
              <div className="text-[11px] font-medium text-slate-500">Claimed</div>
              <div className="text-lg font-bold text-slate-900">{summary.claimed}</div>
            </div>
          </div>

          {/* Filter pills + grouping toggle */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {(
                [
                  ['all', 'All'],
                  ['drops', `Drops (${summary.drops})`],
                  ['active', 'Active'],
                  ['claimed', 'Claimed'],
                  ['expired', 'Closed'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setFilter(key)}
                  className={`min-h-[44px] px-3 rounded-full text-xs font-semibold whitespace-nowrap shrink-0 border ${
                    filter === key
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setGroupByReceipt((g) => !g)}
              className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white text-xs font-medium text-slate-700 self-start sm:self-auto shrink-0"
            >
              {groupByReceipt ? 'View: By receipt' : 'View: All items'}
            </button>
          </div>

          {filtered.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
              No items match this filter.
            </div>
          ) : grouped ? (
            <div className="space-y-4">
              {grouped.map((g) => (
                <div key={g.key} className="space-y-2">
                  <div className="flex items-center justify-between px-1 text-xs text-slate-600">
                    <span className="font-semibold text-slate-800">
                      {g.channel === 'online' ? 'Costco.com order' : `Warehouse #${g.warehouseId || '?'}`} · {g.purchaseDate}
                    </span>
                    <span>{g.items.length} item{g.items.length === 1 ? '' : 's'}</span>
                  </div>
                  <div className="space-y-2.5">{g.items.map(renderCard)}</div>
                </div>
              ))}
            </div>
          ) : (
            <div className="space-y-2.5">{filtered.map(renderCard)}</div>
          )}
        </>
      )}

      {/* Edit item modal */}
      {editing && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 p-4 flex items-center justify-center"
          onClick={() => !savingEdit && setEditing(null)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-item-title"
            onSubmit={submitEdit}
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl max-w-md w-full p-5 space-y-3 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 id="edit-item-title" className="text-base font-bold text-slate-900">
                Edit item #{editing.itemNumber}
              </h3>
              <button
                type="button"
                aria-label="Close"
                disabled={savingEdit}
                onClick={() => setEditing(null)}
                className="w-[44px] h-[44px] flex items-center justify-center text-slate-500"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {editError && (
              <div role="alert" className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-800">
                {editError}
              </div>
            )}
            <div>
              <label htmlFor="edit-item-name" className="block text-xs font-semibold text-slate-700 mb-1">
                Item name
              </label>
              <input
                id="edit-item-name"
                type="text"
                maxLength={120}
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="w-full h-[44px] rounded-lg border border-slate-300 px-3 text-sm"
              />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label htmlFor="edit-item-qty" className="block text-xs font-semibold text-slate-700 mb-1">
                  Qty
                </label>
                <input
                  id="edit-item-qty"
                  type="number"
                  min={1}
                  max={99}
                  step={1}
                  value={editQty}
                  onChange={(e) => setEditQty(e.target.value)}
                  className="w-full h-[44px] rounded-lg border border-slate-300 px-2.5 text-sm"
                />
              </div>
              <div>
                <label htmlFor="edit-item-price" className="block text-xs font-semibold text-slate-700 mb-1">
                  Unit price
                </label>
                <input
                  id="edit-item-price"
                  type="number"
                  inputMode="decimal"
                  min={0.01}
                  step={0.01}
                  value={editPrice}
                  onChange={(e) => setEditPrice(e.target.value)}
                  className="w-full h-[44px] rounded-lg border border-slate-300 px-2.5 text-sm"
                />
              </div>
              <div>
                <label htmlFor="edit-item-savings" className="block text-xs font-semibold text-slate-700 mb-1">
                  Savings/ea
                </label>
                <input
                  id="edit-item-savings"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={0.01}
                  value={editSavings}
                  onChange={(e) => setEditSavings(e.target.value)}
                  className="w-full h-[44px] rounded-lg border border-slate-300 px-2.5 text-sm"
                />
              </div>
            </div>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                disabled={savingEdit}
                onClick={() => setEditing(null)}
                className="flex-1 min-h-[44px] rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="flex-1 min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-50"
              >
                {savingEdit ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
};
