import React from 'react';
import { Download } from 'lucide-react';
import type { UserProfile } from '../lib/api';

interface SettingsViewProps {
  userEmail: string | null;
  profile: UserProfile | null;
  settingsWarehouse: string;
  settingsZip: string;
  busy: boolean;
  onChangeWarehouse: (v: string) => void;
  onChangeZip: (v: string) => void;
  onToggleEmailAlerts: (enabled: boolean) => void;
  onSaveDefaults: () => void;
  onExportData: () => void;
  onSignOut: () => void;
  onDeleteAccount: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  userEmail,
  profile,
  settingsWarehouse,
  settingsZip,
  busy,
  onChangeWarehouse,
  onChangeZip,
  onToggleEmailAlerts,
  onSaveDefaults,
  onExportData,
  onSignOut,
  onDeleteAccount,
}) => {
  return (
    <section className="space-y-4">
      <h2 className="text-lg font-bold text-slate-900">Account &amp; privacy</h2>

      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
        <div className="text-sm">
          <span className="text-slate-500">Signed in as: </span>
          <span className="font-medium text-slate-900">{userEmail}</span>
        </div>
        <label className="flex items-start gap-2.5 text-sm text-slate-800 cursor-pointer pt-1 min-h-[44px]">
          <input
            type="checkbox"
            checked={Boolean(profile?.emailAlertsEnabled)}
            onChange={(e) => onToggleEmailAlerts(e.target.checked)}
            className="mt-1 rounded border-slate-300 w-5 h-5 shrink-0"
          />
          <span>
            <span className="font-medium block">Send price-drop email alerts</span>
            <span className="text-xs text-slate-500">
              Optional. You can turn alerts off anytime (every email includes a one-click unsubscribe link).
            </span>
          </span>
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-100">
          <div>
            <label htmlFor="default-wh" className="block text-xs font-semibold text-slate-700 mb-1">
              Default warehouse #
            </label>
            <input
              id="default-wh"
              type="text"
              inputMode="numeric"
              placeholder="e.g. 1206"
              value={settingsWarehouse}
              onChange={(e) => onChangeWarehouse(e.target.value.replace(/\D/g, '').slice(0, 6))}
              className="w-full h-[44px] rounded-lg border border-slate-300 px-3"
            />
          </div>
          <div>
            <label htmlFor="default-zip" className="block text-xs font-semibold text-slate-700 mb-1">
              Default ZIP code
            </label>
            <input
              id="default-zip"
              type="text"
              inputMode="numeric"
              placeholder="e.g. 27523"
              value={settingsZip}
              onChange={(e) => onChangeZip(e.target.value.replace(/\D/g, '').slice(0, 5))}
              className="w-full h-[44px] rounded-lg border border-slate-300 px-3"
            />
          </div>
        </div>
        <button
          type="button"
          onClick={onSaveDefaults}
          className="w-full min-h-[44px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold"
        >
          Save defaults
        </button>
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
        <h3 className="font-semibold text-sm text-slate-900">Your data</h3>
        <button
          type="button"
          onClick={onExportData}
          className="w-full min-h-[44px] rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-800 flex items-center justify-center gap-2"
        >
          <Download className="w-4 h-4" />
          Export my data (JSON)
        </button>
        <button
          type="button"
          onClick={onSignOut}
          className="w-full min-h-[44px] rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-700"
        >
          Sign out
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onDeleteAccount}
          className="w-full min-h-[44px] rounded-xl border border-rose-300 bg-rose-50 text-sm font-semibold text-rose-700 disabled:opacity-50"
        >
          Delete account &amp; all data
        </button>
      </div>
    </section>
  );
};
