import React from 'react';
import { X } from 'lucide-react';

interface LegalModalProps {
  doc: 'privacy' | 'terms';
  processorName?: string;
  onClose: () => void;
}

export const LegalModal: React.FC<LegalModalProps> = ({ doc, processorName, onClose }) => {
  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 p-4 flex items-center justify-center"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="legal-dialog-title"
        className="bg-white rounded-2xl max-w-lg w-full max-h-[80vh] overflow-y-auto p-5 space-y-3 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="legal-dialog-title" className="text-base font-bold text-slate-900">
            {doc === 'privacy' ? 'Privacy Policy (Summary)' : 'Terms of Use (Summary)'}
          </h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="w-[44px] h-[44px] flex items-center justify-center text-slate-500"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        {doc === 'privacy' ? (
          <div className="text-xs text-slate-700 space-y-2 leading-relaxed">
            <p><strong>What we store:</strong> Your Google Sign-In user ID, verified email, alert preference, and sanitized receipt line items (warehouse #, purchase date, item #, name, quantity, price paid, discount, tax flag).</p>
            <p><strong>Receipt photos:</strong> Photos are cropped/masked locally on your device, transmitted over HTTPS in memory only, and never written to disk, storage, or logs. We recommend covering or cropping out membership numbers, barcodes, card digits, and cashier names.</p>
            <p><strong>Third-party processors:</strong> Hosting and authentication run on Google Cloud / Firebase. Optional photo scanning sends only the cropped image to the active AI processor disclosed on the scan screen ({processorName || 'configured AI provider'}). Opt-in email alerts are delivered via Resend with one-click unsubscribe links.</p>
            <p><strong>Operational logs:</strong> Standard hosting infrastructure logs request metadata (IP address, timestamp, user-agent) temporarily for security and reliability.</p>
            <p><strong>Your rights:</strong> Export your data or permanently delete your account and all saved records anytime under <strong>Account</strong>.</p>
          </div>
        ) : (
          <div className="text-xs text-slate-700 space-y-2 leading-relaxed">
            <p><strong>No affiliation:</strong> This is an independent utility not affiliated with, endorsed by, or sponsored by Costco Wholesale Corporation.</p>
            <p><strong>Estimates only:</strong> 30-day eligibility dates, promo deadlines, and price-drop amounts are informational estimates. Costco determines final price-adjustment eligibility (active membership, same channel/warehouse, receipt requirement, and clearance/manager discretion apply).</p>
            <p><strong>As-is service:</strong> Provided for personal, non-commercial use (18+) with no uptime or refund guarantees. Do not upload sensitive documents beyond redacted receipt line items.</p>
          </div>
        )}
        <button
          type="button"
          onClick={onClose}
          className="w-full min-h-[44px] rounded-xl bg-slate-900 text-white text-sm font-semibold"
        >
          Close
        </button>
      </div>
    </div>
  );
};
