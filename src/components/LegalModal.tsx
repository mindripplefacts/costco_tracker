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
            <p><strong>What we store:</strong> Your sign-in user ID (Google Sign-In or passwordless email link), verified email address, alert preference, and sanitized receipt line items (warehouse #, purchase date, item #, name, quantity, price paid, discount, tax flag).</p>
            <p><strong>Receipt photos &amp; on-device scanning:</strong> When you pick a photo, text scanning and auto-redaction run locally in your browser using self-hosted files (cached locally by your browser; no receipt image is sent to third-party CDNs). If you choose the optional AI photo scan, only the cropped and blacked-out image is transmitted over HTTPS in memory and never stored by us.</p>
            <p><strong>Temporary browser storage:</strong> If you preview a receipt before signing in, only the sanitized draft (never raw photos or pasted text) is temporarily stored in your browser for up to 60 minutes so it survives a sign-in redirect. If you request an email sign-in link, your email is temporarily held in browser storage for up to 60 minutes and cleared after completing or cancelling sign-in.</p>
            <p><strong>Third-party processors:</strong> Hosting and authentication run on Google Cloud / Firebase. Optional AI photo scanning sends only the redacted image to the active processor shown on the scan screen ({processorName || 'configured AI provider'}). Opt-in email alerts are delivered via Resend with one-click unsubscribe links.</p>
            <p><strong>Operational logs:</strong> Standard hosting infrastructure logs request metadata (IP address, timestamp, user-agent) temporarily for security and reliability.</p>
            <p><strong>Your rights:</strong> Export your data or permanently delete your account and all saved records anytime under <strong>Account</strong>. Private beta feedback/deletion requests can also be sent via the project repository owner.</p>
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
