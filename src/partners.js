// /partners/: fills in the program's live terms (GET /public/affiliate on the account API).
import { ACCOUNT_API_BASE } from './auth.js';

const fmt = (n) => `${Number(n).toLocaleString(undefined, { maximumFractionDigits: 1 })}%`;
const set = (selector, text) => document.querySelectorAll(selector).forEach((node) => { node.textContent = text; });

try {
  const res = await fetch(`${ACCOUNT_API_BASE}/public/affiliate`);
  if (res.ok) {
    const terms = await res.json();
    set('[data-aff="plan"]', fmt(Math.max(terms.rates['lyrsoft-plan'], terms.rates['lyrcloud-plan'])));
    set('[data-aff="months"]', terms.recurringMonths);
    set('[data-aff="days"]', terms.attributionDays);
    set('[data-aff="hold"]', terms.holdDays);
    set('[data-aff="min"]', `$${(terms.minPayoutCents / 100).toFixed(terms.minPayoutCents % 100 ? 2 : 0)}`);
    for (const [id, rate] of Object.entries(terms.rates)) set(`[data-aff-rate="${id}"]`, fmt(rate));
    for (const [id, bonus] of Object.entries(terms.tierBonus)) set(`[data-aff-tier="${id}"]`, `+${fmt(bonus)}`);
  }
} catch {
  // the defaults written in the page stay
}
