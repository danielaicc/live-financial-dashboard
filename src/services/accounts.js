/**
 * Accounts you add yourself, with no bank connection. They hold transactions
 * imported from bank files (CSV, QFX/OFX), and an optional balance you type
 * in, since no bank is reporting one.
 */
import { SettingsError } from './accountSettings.js';
import { localDate } from './sync.js';

/** The kinds of account the form offers, and how each is stored. */
export const ACCOUNT_KINDS = {
  checking: { type: 'depository', subtype: 'checking', kind: 'asset', label: 'Checking' },
  savings: { type: 'depository', subtype: 'savings', kind: 'asset', label: 'Savings' },
  credit_card: { type: 'credit', subtype: 'credit card', kind: 'liability', label: 'Credit card' },
  mortgage: { type: 'loan', subtype: 'mortgage', kind: 'liability', label: 'Mortgage' },
  car_loan: { type: 'loan', subtype: 'auto', kind: 'liability', label: 'Car loan' },
  student_loan: { type: 'loan', subtype: 'student', kind: 'liability', label: 'Student loan' },
  loan: { type: 'loan', subtype: 'loan', kind: 'liability', label: 'Other loan' },
  real_estate: { type: 'real_estate', subtype: 'property', kind: 'asset', label: 'Real estate' },
  vehicle: { type: 'other', subtype: 'vehicle', kind: 'asset', label: 'Vehicle' },
  investment: { type: 'investment', subtype: 'brokerage', kind: 'asset', label: 'Investment / retirement' },
  valuables: { type: 'other', subtype: 'valuables', kind: 'asset', label: 'Cash & valuables' },
  other_liability: { type: 'loan', subtype: 'other', kind: 'liability', label: 'Other liability' },
  other: { type: 'other', subtype: null, kind: 'asset', label: 'Other' },
};

const MONEY_RE = /^-?\d+(\.\d{1,2})?$/;
function balanceToCents(value) {
  if (value == null || String(value).trim() === '') return null;
  const v = String(value).replace(/[$,\s]/g, '');
  if (!MONEY_RE.test(v)) throw new SettingsError('The balance must be an amount like 1250 or 1250.75.');
  return Math.round(Number(v) * 100);
}

function setBalance(db, accountId, cents, today = localDate()) {
  db.prepare(
    `INSERT INTO balance_snapshots (account_id, as_of_date, current_cents) VALUES (?, ?, ?)
     ON CONFLICT (account_id, as_of_date) DO UPDATE SET current_cents = excluded.current_cents, recorded_at = datetime('now')`
  ).run(accountId, today, cents);
}

/**
 * Adds an account of your own. `kind` is one of ACCOUNT_KINDS. `balance` is
 * optional: for a card or loan it is the amount you owe.
 */
export function addFileAccount(db, { name, institution, kind, mask, balance } = {}, { today } = {}) {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) throw new SettingsError('Give the account a name.');
  if (cleanName.length > 60) throw new SettingsError('Keep the account name to 60 characters or fewer.');
  const shape = ACCOUNT_KINDS[kind];
  if (!shape) throw new SettingsError(`Pick what kind of account this is (${Object.keys(ACCOUNT_KINDS).join(', ')}).`);
  const bank = String(institution ?? '').trim().slice(0, 60) || null;
  const last4 = String(mask ?? '').trim();
  if (last4 && !/^\d{2,6}$/.test(last4)) throw new SettingsError('The last digits should be numbers only, like 1234.');
  const cents = balanceToCents(balance);
  return db.transaction(() => {
    const id = db
      .prepare(
        `INSERT INTO accounts (connection_id, name, mask, type, subtype, kind, manual_institution)
         VALUES (NULL, ?, ?, ?, ?, ?, ?)`
      )
      .run(cleanName, last4 || null, shape.type, shape.subtype, shape.kind, bank).lastInsertRowid;
    if (cents != null) setBalance(db, id, cents, today);
    return Number(id);
  })();
}

const fileAccount = (db, id) =>
  db.prepare('SELECT id, name FROM accounts WHERE id = ? AND connection_id IS NULL').get(Number(id));

/** Sets today's balance on one of your own accounts. Returns false if it is not one. */
export function setFileAccountBalance(db, id, balance, { today } = {}) {
  const account = fileAccount(db, id);
  if (!account) return false;
  const cents = balanceToCents(balance);
  if (cents == null) throw new SettingsError('Type the balance, like 1250 or 1250.75.');
  setBalance(db, account.id, cents, today);
  return true;
}

/** Removes one of your own accounts and everything imported into it. */
export function deleteFileAccount(db, id) {
  const account = fileAccount(db, id);
  if (!account) return null;
  return db.transaction(() => {
    const transactions = db.prepare('SELECT COUNT(*) FROM transactions WHERE account_id = ?').pluck().get(account.id);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(account.id);
    return { deleted: true, transactions };
  })();
}
