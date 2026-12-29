import React, { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Plus, Trash2 } from 'lucide-react';
import type { Channel, ParsedReceiptDraft, ReceiptLineDraft } from '@core/types';
import { computeNetUnitPrice, roundMoney } from '@core/eligibility';

interface ReviewItemsProps {
  draft: ParsedReceiptDraft;
  saving: boolean;
  onBack: () => void;
  onSave: (payload: {
    channel: Channel;
    warehouseId: string | null;
    zipCode: string | null;
    purchaseDate: string;
    subtotal: number | null;
    tax: number | null;
    items: ReceiptLineDraft[];
  }) => void;
}

export const ReviewItems: React.FC<ReviewItemsProps> = ({ draft, saving, onBack, onSave }) => {
  const [channel, setChannel] = useState<Channel>(draft.channel);
  const [warehouseId, setWarehouseId] = useState(draft.warehouseId || '');
  const [zipCode, setZipCode] = useState(draft.zipCode || '');
  const [purchaseDate, setPurchaseDate] = useState(draft.purchaseDate);
  const [items, setItems] = useState<ReceiptLineDraft[]>(draft.items);
  const [formError, setFormError] = useState<string | null>(null);

  const totals = useMemo(() => {
    const netTotal = items.reduce(
      (sum, it) => sum + computeNetUnitPrice(it.unitPricePaid, it.instantSavingsPerUnit) * Math.max(1, it.qty),
      0
    );
    const totalSavings = items.reduce(
      (sum, it) => sum + Math.max(0, it.instantSavingsPerUnit) * Math.max(1, it.qty),
      0
    );
    return { netTotal: roundMoney(netTotal), totalSavings: roundMoney(totalSavings) };
  }, [items]);

  const updateItem = (idx: number, patch: Partial<ReceiptLineDraft>) => {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  };

  const addBlankItem = () => {
    setItems((prev) => [
      ...prev,
      {
        itemNumber: '',
        name: '',
        qty: 1,
        unitPricePaid: 0,
        instantSavingsPerUnit: 0,
        taxable: false,
      },
    ]);
  };

  const removeItem = (idx: number) => {
    setItems((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (channel === 'warehouse' && !/^\d{1,6}$/.test(warehouseId.trim())) {
      setFormError('Enter a numeric Costco warehouse number (e.g., 1206).');
      return;
    }
    if (zipCode.trim() && !/^\d{5}$/.test(zipCode.trim())) {
      setFormError('ZIP code must be 5 digits (or leave blank).');
      return;
    }
    if (items.length === 0) {
      setFormError('Add at least one item to track.');
      return;
    }
    for (const it of items) {
      if (!/^\d{4,12}$/.test(it.itemNumber.replace(/\D/g, ''))) {
        setFormError(`Item "${it.name || '(untitled)'}" needs a 4–12 digit Costco item number.`);
        return;
      }
      if (!it.name.trim()) {
        setFormError(`Item #${it.itemNumber} needs a short name.`);
        return;
      }
      if (!(it.unitPricePaid > 0)) {
        setFormError(`Item #${it.itemNumber} needs a price paid greater than $0.`);
        return;
      }
    }

    onSave({
      channel,
      warehouseId: channel === 'online' ? null : warehouseId.trim(),
      zipCode: zipCode.trim() || null,
      purchaseDate,
      subtotal: draft.subtotal,
      tax: draft.tax,
      items: items.map((it) => ({
        ...it,
        itemNumber: it.itemNumber.replace(/\D/g, ''),
        name: it.name.trim(),
        qty: Math.max(1, Math.round(it.qty || 1)),
        instantSavingsPerUnit: Math.max(0, Math.min(it.unitPricePaid, it.instantSavingsPerUnit || 0)),
      })),
    });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-bold text-slate-900">Confirm receipt items</h2>
          <p className="text-xs text-slate-600">
            Double-check item numbers, prices, and instant-savings discounts before starting 30-day tracking.
          </p>
        </div>
        {draft.scrubbedFields > 0 && (
          <span className="shrink-0 rounded-full bg-emerald-100 text-emerald-800 text-xs font-medium px-2.5 py-1">
            {draft.scrubbedFields} private field{draft.scrubbedFields === 1 ? '' : 's'} removed
          </span>
        )}
      </div>

      {draft.warnings.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 space-y-1">
          {draft.warnings.map((w, i) => (
            <div key={i} className="flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600" />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {formError && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
          {formError}
        </div>
      )}

      <div className="rounded-2xl border border-slate-200 bg-white p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 shadow-xs">
        <div>
          <label className="block text-xs font-semibold text-slate-700 mb-1">Purchase channel</label>
          <select
            value={channel}
            onChange={(e) => setChannel(e.target.value as Channel)}
            className="w-full rounded-lg border border-slate-300 px-3 py-2 bg-white"
          >
            <option value="warehouse">In-warehouse receipt</option>
            <option value="online">Costco.com online order</option>
          </select>
        </div>

        <div>
          <label className="block text-xs font-semibold text-slate-700 mb-1">Purchase date</label>
          <input
            type="date"
            value={purchaseDate}
            onChange={(e) => setPurchaseDate(e.target.value)}
            required
            className="w-full rounded-lg border border-slate-300 px-3 py-2"
          />
        </div>

        {channel === 'warehouse' && (
          <>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Warehouse # <span className="text-rose-600">*</span>
              </label>
              <input
                type="text"
                inputMode="numeric"
                placeholder="e.g. 1206 (Apex, NC)"
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">ZIP code (optional)</label>
              <input
                type="text"
                inputMode="numeric"
                placeholder="e.g. 27523"
                value={zipCode}
                onChange={(e) => setZipCode(e.target.value.replace(/\D/g, '').slice(0, 5))}
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>
          </>
        )}
      </div>

      <div className="space-y-2.5">
        {items.map((it, idx) => {
          const netUnit = computeNetUnitPrice(it.unitPricePaid || 0, it.instantSavingsPerUnit || 0);
          return (
            <div key={idx} className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs space-y-2.5">
              <div className="grid grid-cols-12 gap-2 items-end">
                <div className="col-span-5 sm:col-span-3">
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Item #</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={it.itemNumber}
                    onChange={(e) => updateItem(idx, { itemNumber: e.target.value.replace(/\D/g, '').slice(0, 12) })}
                    placeholder="6262016"
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-sm"
                  />
                </div>
                <div className="col-span-6 sm:col-span-8">
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Name</label>
                  <input
                    type="text"
                    value={it.name}
                    onChange={(e) => updateItem(idx, { name: e.target.value })}
                    placeholder="KS Bath Tissue 30ct"
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm"
                  />
                </div>
                <div className="col-span-1 flex justify-end">
                  <button
                    type="button"
                    aria-label="Remove item"
                    onClick={() => removeItem(idx)}
                    className="p-2 text-slate-400 hover:text-rose-600 rounded-lg"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-4 gap-2 items-center">
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Qty</label>
                  <input
                    type="number"
                    min={1}
                    max={99}
                    value={it.qty}
                    onChange={(e) => updateItem(idx, { qty: Math.max(1, parseInt(e.target.value, 10) || 1) })}
                    className="w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Price ea</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={it.unitPricePaid || ''}
                    onChange={(e) => updateItem(idx, { unitPricePaid: Number(e.target.value) || 0 })}
                    className="w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Instant off</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={it.instantSavingsPerUnit || ''}
                    placeholder="0.00"
                    onChange={(e) => updateItem(idx, { instantSavingsPerUnit: Math.max(0, Number(e.target.value) || 0) })}
                    className="w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                  />
                </div>
                <div className="text-right">
                  <div className="text-[11px] text-slate-500">Net ea</div>
                  <div className="font-semibold text-sm text-emerald-700">${netUnit.toFixed(2)}</div>
                </div>
              </div>

              <label className="inline-flex items-center gap-1.5 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={it.taxable}
                  onChange={(e) => updateItem(idx, { taxable: e.target.checked })}
                  className="rounded border-slate-300"
                />
                Taxable line
              </label>
            </div>
          );
        })}

        <button
          type="button"
          onClick={addBlankItem}
          className="w-full py-2.5 rounded-xl border border-dashed border-slate-300 text-sm font-medium text-slate-600 hover:border-slate-400 hover:bg-white flex items-center justify-center gap-1.5"
        >
          <Plus className="w-4 h-4" />
          Add another item
        </button>
      </div>

      <div className="rounded-xl bg-slate-100 px-4 py-3 flex items-center justify-between text-sm">
        <div>
          <span className="font-medium text-slate-700">{items.length} item{items.length === 1 ? '' : 's'}</span>
          {totals.totalSavings > 0 && (
            <span className="ml-2 text-emerald-700 text-xs font-medium">
              (includes ${totals.totalSavings.toFixed(2)} instant savings)
            </span>
          )}
        </div>
        <span className="font-bold text-slate-900">Net: ${totals.netTotal.toFixed(2)}</span>
      </div>

      <div className="flex gap-3">
        <button
          type="button"
          onClick={onBack}
          disabled={saving}
          className="flex-1 py-3 rounded-xl border border-slate-300 bg-white font-medium text-slate-700"
        >
          Back
        </button>
        <button
          type="submit"
          disabled={saving}
          className="flex-1 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
        >
          <CheckCircle2 className="w-4 h-4" />
          {saving ? 'Saving…' : 'Start 30-day tracking'}
        </button>
      </div>
    </form>
  );
};
