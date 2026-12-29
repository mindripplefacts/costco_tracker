import React, { useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Plus, Trash2, X } from 'lucide-react';
import type { Channel, ParsedReceiptDraft, ReceiptLineDraft } from '@core/types';
import { computeNetUnitPrice, isValidCalendarDate, roundMoney } from '@core/eligibility';

interface EditableRow {
  rowKey: string;
  itemNumber: string;
  name: string;
  qtyText: string;
  priceText: string;
  savingsText: string;
  taxable: boolean;
}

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

let rowCounter = 1;
function toEditableRow(it: ReceiptLineDraft): EditableRow {
  return {
    rowKey: `row_${rowCounter++}`,
    itemNumber: it.itemNumber,
    name: it.name,
    qtyText: String(it.qty || 1),
    priceText: it.unitPricePaid > 0 ? it.unitPricePaid.toFixed(2) : '',
    savingsText: it.instantSavingsPerUnit > 0 ? it.instantSavingsPerUnit.toFixed(2) : '',
    taxable: it.taxable,
  };
}

function parseMoney(str: string): number {
  const n = Number(str.replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parseQty(str: string): number {
  const n = parseInt(str, 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(99, n) : 0;
}

export const ReviewItems: React.FC<ReviewItemsProps> = ({ draft, saving, onBack, onSave }) => {
  const alertRef = useRef<HTMLDivElement | null>(null);
  const [channel, setChannel] = useState<Channel>(draft.channel);
  const [warehouseId, setWarehouseId] = useState(draft.warehouseId || '');
  const [zipCode, setZipCode] = useState(draft.zipCode || '');
  const [purchaseDate, setPurchaseDate] = useState(draft.purchaseDate);
  const [rows, setRows] = useState<EditableRow[]>(() => draft.items.map(toEditableRow));
  const [formError, setFormError] = useState<string | null>(null);

  const showError = (msg: string) => {
    setFormError(msg);
    requestAnimationFrame(() => {
      alertRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };

  const totals = useMemo(() => {
    let netTotal = 0;
    let totalSavings = 0;
    for (const r of rows) {
      const qty = Math.max(1, parseQty(r.qtyText) || 1);
      const price = parseMoney(r.priceText);
      const savings = Math.min(price, parseMoney(r.savingsText));
      netTotal += computeNetUnitPrice(price, savings) * qty;
      totalSavings += savings * qty;
    }
    return { netTotal: roundMoney(netTotal), totalSavings: roundMoney(totalSavings) };
  }, [rows]);

  const updateRow = (rowKey: string, patch: Partial<EditableRow>) => {
    setRows((prev) => prev.map((r) => (r.rowKey === rowKey ? { ...r, ...patch } : r)));
  };

  const addBlankRow = () => {
    setRows((prev) => [
      ...prev,
      toEditableRow({
        itemNumber: '',
        name: '',
        qty: 1,
        unitPricePaid: 0,
        instantSavingsPerUnit: 0,
        taxable: false,
      }),
    ]);
  };

  const removeRow = (rowKey: string) => {
    setRows((prev) => prev.filter((r) => r.rowKey !== rowKey));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setFormError(null);

    if (!isValidCalendarDate(purchaseDate)) {
      showError('Please enter a valid purchase date.');
      return;
    }
    if (channel === 'warehouse' && !/^\d{1,6}$/.test(warehouseId.trim())) {
      showError('Enter a numeric Costco warehouse number (e.g., 1206).');
      return;
    }
    if (channel === 'warehouse' && zipCode.trim() && !/^\d{5}$/.test(zipCode.trim())) {
      showError('ZIP code must be 5 digits (or leave blank).');
      return;
    }
    if (rows.length === 0) {
      showError('Add at least one item to track.');
      return;
    }

    const items: ReceiptLineDraft[] = [];
    for (const r of rows) {
      const sku = r.itemNumber.replace(/\D/g, '');
      if (!/^\d{4,10}$/.test(sku)) {
        showError(`Item "${r.name || '(untitled)'}" needs a 4–10 digit Costco item number.`);
        return;
      }
      if (!r.name.trim()) {
        showError(`Item #${sku} needs a short name.`);
        return;
      }
      const qty = parseQty(r.qtyText);
      if (qty < 1) {
        showError(`Item #${sku} needs a quantity of at least 1.`);
        return;
      }
      const unitPricePaid = roundMoney(parseMoney(r.priceText));
      if (!(unitPricePaid > 0)) {
        showError(`Item #${sku} needs a price paid greater than $0.`);
        return;
      }
      const instantSavingsPerUnit = roundMoney(parseMoney(r.savingsText));
      if (instantSavingsPerUnit > unitPricePaid) {
        showError(`Instant savings on item #${sku} cannot exceed price paid ($${unitPricePaid.toFixed(2)}).`);
        return;
      }
      items.push({
        itemNumber: sku,
        name: r.name.trim(),
        qty,
        unitPricePaid,
        instantSavingsPerUnit,
        taxable: r.taxable,
      });
    }

    onSave({
      channel,
      warehouseId: channel === 'online' ? null : warehouseId.trim(),
      zipCode: channel === 'online' ? null : zipCode.trim() || null,
      purchaseDate,
      subtotal: draft.subtotal,
      tax: draft.tax,
      items,
    });
  };

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-bold text-slate-900">Confirm receipt items</h2>
          <p className="text-xs text-slate-600">
            Verify item numbers, prices, and instant-savings discounts before starting 30-day tracking.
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
        <div
          ref={alertRef}
          role="alert"
          className="scroll-mt-24 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800 flex items-start justify-between gap-2"
        >
          <span>{formError}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setFormError(null)}
            className="p-1 text-rose-600 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <div className="rounded-2xl border border-slate-200 bg-white p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 shadow-xs">
        <div>
          <label className="block text-xs font-semibold text-slate-700 mb-1">Purchase channel</label>
          <select
            value={channel}
            onChange={(e) => setChannel(e.target.value as Channel)}
            className="w-full h-[44px] rounded-lg border border-slate-300 px-3 bg-white"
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
            className="w-full h-[44px] rounded-lg border border-slate-300 px-3"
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
                placeholder="e.g. 1206"
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="w-full h-[44px] rounded-lg border border-slate-300 px-3"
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
                className="w-full h-[44px] rounded-lg border border-slate-300 px-3"
              />
            </div>
          </>
        )}
      </div>

      <div className="space-y-3">
        {rows.map((r) => {
          const price = parseMoney(r.priceText);
          const savings = Math.min(price, parseMoney(r.savingsText));
          const netUnit = computeNetUnitPrice(price, savings);
          return (
            <div key={r.rowKey} className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs space-y-2.5">
              <div className="flex gap-2 items-end">
                <div className="w-[110px] sm:w-[130px] shrink-0">
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Item #</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={r.itemNumber}
                    onChange={(e) => updateRow(r.rowKey, { itemNumber: e.target.value.replace(/\D/g, '').slice(0, 10) })}
                    placeholder="6262016"
                    className="w-full h-[44px] rounded-lg border border-slate-300 px-2.5 font-mono text-sm"
                  />
                </div>
                <div className="flex-1 min-w-0">
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Name</label>
                  <input
                    type="text"
                    value={r.name}
                    onChange={(e) => updateRow(r.rowKey, { name: e.target.value })}
                    placeholder="Bath Tissue 30ct"
                    className="w-full h-[44px] rounded-lg border border-slate-300 px-2.5 text-sm"
                  />
                </div>
                <button
                  type="button"
                  aria-label="Remove item"
                  onClick={() => removeRow(r.rowKey)}
                  className="w-[44px] h-[44px] shrink-0 flex items-center justify-center text-slate-400 hover:text-rose-600 rounded-lg border border-transparent hover:border-rose-200"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>

              {/* 2x2 grid on narrow phones (<sm), 4-column row on tablets/desktop */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 items-end">
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Qty</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={r.qtyText}
                    onChange={(e) => updateRow(r.rowKey, { qtyText: e.target.value.replace(/\D/g, '').slice(0, 2) })}
                    placeholder="1"
                    className="w-full h-[44px] rounded-lg border border-slate-300 px-2.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Price ea ($)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={r.priceText}
                    onChange={(e) => updateRow(r.rowKey, { priceText: e.target.value.replace(/[^0-9.]/g, '') })}
                    placeholder="0.00"
                    className="w-full h-[44px] rounded-lg border border-slate-300 px-2.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-0.5">Instant off ($)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={r.savingsText}
                    onChange={(e) => updateRow(r.rowKey, { savingsText: e.target.value.replace(/[^0-9.]/g, '') })}
                    placeholder="0.00"
                    className="w-full h-[44px] rounded-lg border border-slate-300 px-2.5 text-sm"
                  />
                </div>
                <div className="h-[44px] px-2.5 rounded-lg bg-emerald-50 border border-emerald-100 flex flex-col justify-center text-right">
                  <div className="text-[10px] leading-tight text-emerald-700 font-medium">Net ea</div>
                  <div className="font-bold text-sm leading-tight text-emerald-800">${netUnit.toFixed(2)}</div>
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-slate-600 min-h-[32px]">
                <input
                  type="checkbox"
                  checked={r.taxable}
                  onChange={(e) => updateRow(r.rowKey, { taxable: e.target.checked })}
                  className="rounded border-slate-300 w-4 h-4"
                />
                Taxable line
              </label>
            </div>
          );
        })}

        <button
          type="button"
          onClick={addBlankRow}
          className="w-full min-h-[46px] py-2.5 rounded-xl border border-dashed border-slate-300 text-sm font-medium text-slate-600 hover:border-slate-400 hover:bg-white flex items-center justify-center gap-1.5"
        >
          <Plus className="w-4 h-4" />
          Add another item
        </button>
      </div>

      <div className="rounded-xl bg-slate-100 px-4 py-3 flex items-center justify-between gap-2 text-sm flex-wrap">
        <div>
          <span className="font-medium text-slate-700">
            {rows.length} item{rows.length === 1 ? '' : 's'}
          </span>
          {totals.totalSavings > 0 && (
            <span className="ml-2 text-emerald-700 text-xs font-medium">
              (includes ${totals.totalSavings.toFixed(2)} off)
            </span>
          )}
        </div>
        <span className="font-bold text-slate-900">Net: ${totals.netTotal.toFixed(2)}</span>
      </div>

      <div className="flex gap-3">
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            if (rows.length > 0 && !window.confirm('Go back and discard unsaved edits?')) return;
            onBack();
          }}
          className="w-[100px] sm:w-[130px] shrink-0 min-h-[48px] py-3 rounded-xl border border-slate-300 bg-white font-medium text-sm text-slate-700"
        >
          Back
        </button>
        <button
          type="submit"
          disabled={saving}
          className="flex-1 min-h-[48px] px-4 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-sm flex items-center justify-center gap-2 whitespace-nowrap disabled:opacity-50"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          {saving ? 'Saving…' : 'Start tracking'}
        </button>
      </div>
    </form>
  );
};
