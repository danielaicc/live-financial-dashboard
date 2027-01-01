/**
 * Bank feeds: services where one key brings in accounts from many banks.
 * SimpleFIN is the first. The provider (src/providers/simplefin.js) fetches
 * and tidies what the service sends; this file decides what to do with it.
 *
 *   connect    the person pastes a token; the accounts behind it are listed
 *   choose     they say what each one is: new, one they already have, or not wanted
 *   sync       balances and transactions arrive on the same schedule as Plaid
 *
 * Saved rows look like any other account and transaction, with the provider's
 * id as `source`. The key itself is a secret: it lives with the Plaid keys in
 * settings, never in the database, and only comes here through `readSecret`.
 *
 * Money already here is never counted twice. A person can point a feed account
 * at one they fill from bank files, and a transaction that is already there
 * (same amount, within a few days) is taken over instead of added again.
 *
 * No Node-only imports: this also runs on Cloudflare and in the browser demo.
 */
import { ACCOUNT_KINDS } from './accounts.js';
import { SettingsError } from './accountSettings.js';
import { addDays } from './classification.js';
import { detachConnection } from './connections.js';
import { applyRules } from './corrections.js';
import { categorize } from './imports.js';
import { replaceHoldings } from './investments.js';
import { localDate } from './localDate.js';
import { cleanSymbol } from './securities.js';
import { FeedError } from '../providers/simplefin.js';

export const FEED_KINDS = ['checking', 'savings', 'credit_card', 'loan', 'investment', 'other'];

const DAY_MS = 86_400_000;
const OVERLAP_DAYS = 14; // look back a little each time: banks post late
const FIRST_WINDOWS = 4; // about six months; most banks give three
const FULL_WINDOWS = 8; // about a year
const RECENT_MS = 30 * 60_000; // SimpleFIN gets new data about once a day
const SAME_DAYS = 3; // file and feed can disagree on the day
const PENDING_DAYS = 10; // a pending charge can take this long to post

const daysApart = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY_MS;
const utcMs = (stamp) => (stamp ? Date.parse(`${stamp.replace(' ', 'T')}Z`) : NaN);

/**
 * A balance as this app stores it. Feeds send money you have as positive and
 * what you owe as negative, except that some banks send what you owe as positive.
 */
export function storedBalance(cents, { type, kind }, owedIsPositive = false) {
  if (cents == null) return null;
  if (kind !== 'liability') return cents;
  if (type === 'loan') return Math.abs(cents); // nobody's loan owes them money
  return owedIsPositive ? cents : 0 - cents;
}

/** "Checking (1234)", "Visa ...1234" and "Card-1234" end in the account's last digits; "Fund 2045" does not. */
export function lastDigits(name) {
  return /(?:\(|\.{2,}|…|[xX*]+|-|#)\s?(\d{4})\)?$/.exec(name)?.[1] ?? null;
}

// Moves between your own accounts are not spending. Other names for them
// (card payments, ATM) are already known to categorize().
const TRANSFER = /\b(TRANSFER|XFER)\b/i;

function categoryFor(t, isCard) {
  const c = categorize(t, { isCard, learned: null });
  if (c.primary || isCard || !TRANSFER.test(t.description)) return c;
  return t.amount_cents < 0
    ? { primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_ACCOUNT_TRANSFER' }
    : { primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_ACCOUNT_TRANSFER' };
}

/** Pairs new transactions with rows that are the same payment under another name. Each row is used once. */
function matchExisting(fresh, rows, { source, from }) {
  const byAmount = new Map();
  for (const r of rows) {
    if (!byAmount.has(r.amount_cents)) byAmount.set(r.amount_cents, []);
    byAmount.get(r.amount_cents).push(r);
  }
  const pairs = [];
  for (const t of fresh) {
    for (const r of byAmount.get(t.amount_cents) ?? []) {
      const wasPending = r.source === source && r.pending === 1;
      // A posted row from this same feed only counts when the feed should have
      // sent it again and did not, which means its id changed.
      if (!wasPending && (t.pending || (r.source === source && r.date < from))) continue;
      const days = daysApart(t.date, r.date);
      if (days <= (wasPending ? PENDING_DAYS : SAME_DAYS)) pairs.push({ t, r, rank: (wasPending ? 0 : 100) + days });
    }
  }
  pairs.sort((a, b) => a.rank - b.rank);
  const matched = new Map();
  const used = new Set();
  for (const { t, r } of pairs) {
    if (matched.has(t) || used.has(r.id)) continue;
    matched.set(t, r.id);
    used.add(r.id);
  }
  return matched;
}

/** Saves one account's transactions. `complete` is false when the bank said some are missing. */
function saveTransactions(db, source, feed, account, incoming, { from, today, complete }) {
  const counts = { added: 0, modified: 0, removed: 0 };
  const items = incoming.map((t) => ({
    ...t,
    // Ids are only unique inside an account.
    key: `${feed.provider_account_id}:${t.id}`,
    date: t.date ?? today,
  }));
  const keys = new Set(items.map((t) => t.key));
  const dates = items.map((t) => t.date);
  const first = dates.reduce((a, b) => (b < a ? b : a), from);
  const last = dates.reduce((a, b) => (b > a ? b : a), today);
  const rows = db
    .prepare(
      `SELECT id, source, provider_transaction_id AS key, date, authorized_date, amount_cents, description, merchant_name, category_primary, pending
         FROM transactions WHERE account_id = ? AND date BETWEEN ? AND ?`
    )
    .all(account.id, addDays(first, -PENDING_DAYS), addDays(last, PENDING_DAYS));
  const known = new Map(rows.filter((r) => r.source === source).map((r) => [r.key, r]));
  // A row can sit outside the dates above when the bank moved its date a lot.
  const byKey = db.prepare(
    `SELECT id, source, provider_transaction_id AS key, date, authorized_date, amount_cents, description, merchant_name, category_primary, pending
       FROM transactions WHERE source = ? AND provider_transaction_id = ?`
  );
  const existing = (key) => known.get(key) ?? byKey.get(source, key);

  const insert = db.prepare(
    `INSERT INTO transactions (account_id, source, provider_transaction_id, date, authorized_date, amount_cents, currency, description,
                               merchant_name, category_primary, category_detailed, pending, raw_json)
     VALUES (@accountId, @source, @key, @date, @authorized_date, @amount_cents, @currency, @description,
             @merchant_name, @primary, @detailed, @pending, @raw)`
  );
  // Keeps the first category: people learn to expect it, and rules sit on top.
  const update = db.prepare(
    `UPDATE transactions SET account_id = @accountId, source = @source, provider_transaction_id = @key, import_batch_id = NULL,
            date = @date, authorized_date = @authorized_date, amount_cents = @amount_cents, currency = @currency,
            description = @description, merchant_name = @merchant_name, pending = @pending, raw_json = @raw,
            category_detailed = CASE WHEN category_primary IS NULL THEN @detailed ELSE category_detailed END,
            category_primary = COALESCE(category_primary, @primary), updated_at = datetime('now')
      WHERE id = @id`
  );

  const fresh = items.filter((t) => !existing(t.key));
  const matched = matchExisting(fresh, rows.filter((r) => !(r.source === source && keys.has(r.key))), { source, from });
  const isCard = account.type === 'credit';
  for (const t of items) {
    const old = existing(t.key);
    if (old && ['date', 'authorized_date', 'amount_cents', 'description', 'merchant_name'].every((k) => old[k] === t[k]) && old.pending === Number(t.pending)) continue;
    const id = old?.id ?? matched.get(t);
    const category = categoryFor(t, isCard);
    const values = {
      accountId: account.id, source, key: t.key, date: t.date, authorized_date: t.authorized_date, amount_cents: t.amount_cents,
      currency: account.currency, description: t.description, merchant_name: t.merchant_name,
      primary: category.primary, detailed: category.detailed, pending: Number(t.pending),
      raw: JSON.stringify({ id: t.id, bank_category: t.bank_category }),
    };
    if (id == null) {
      insert.run(values);
      counts.added++;
    } else {
      update.run({ ...values, id });
      counts.modified++;
    }
  }
  if (complete) {
    // Pending charges that were dropped by the bank, or posted for another amount.
    const taken = new Set(matched.values());
    const drop = db.prepare('DELETE FROM transactions WHERE id = ?');
    for (const r of rows) {
      if (r.source === source && r.pending === 1 && r.date >= from && !keys.has(r.key) && !taken.has(r.id)) counts.removed += drop.run(r.id).changes;
    }
  }
  if (keys.size) applyRules(db, { source, providerIds: [...keys] });
  return counts;
}

/**
 * `provider` is the client from src/providers/. `readSecret` and `saveSecret`
 * reach the one place its key is kept. `mode` is 'sandbox' in Plaid's practice
 * mode, where real banks must not appear.
 */
export function createBankFeeds({
  db,
  provider,
  environment,
  mode = 'real',
  readSecret,
  saveSecret,
  now = () => Date.now(),
}) {
  const source = provider.id;
  const available = mode !== 'sandbox';

  // One thing at a time, so a sync never runs while accounts are being chosen.
  let queue = Promise.resolve();
  const inTurn = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  const connection = () => db.prepare('SELECT * FROM connections WHERE provider = ? AND environment = ?').get(source, environment);
  const feedAccounts = (connectionId) => db.prepare('SELECT * FROM feed_accounts WHERE connection_id = ? ORDER BY institution, name, id').all(connectionId);

  function requestsLeft(connectionId) {
    const since = new Date(now() - DAY_MS).toISOString().replace('T', ' ').slice(0, 19);
    const used = db.prepare('SELECT COALESCE(SUM(requests), 0) FROM sync_runs WHERE connection_id = ? AND started_at > ?').pluck().get(connectionId, since);
    return Math.max(0, provider.requestsPerDay - used);
  }
  const limitMessage = `${provider.label} allows about ${provider.requestsPerDay} updates a day, and today's are used up. Updates start again by themselves within a day.`;

  /** Runs `fn(fetch)` as one logged sync attempt. Whatever happens, the requests it used are counted. */
  async function logged(conn, fn) {
    const runId = db.prepare('INSERT INTO sync_runs (connection_id, started_at) VALUES (?, ?)')
      .run(conn.id, new Date(now()).toISOString().replace('T', ' ').slice(0, 19)).lastInsertRowid;
    const count = db.prepare('UPDATE sync_runs SET requests = requests + 1 WHERE id = ?');
    const fetch = (options) => {
      count.run(runId);
      return provider.fetchAccounts(readSecret(), options);
    };
    const finish = db.prepare(`UPDATE sync_runs SET status = ?, finished_at = datetime('now'), added = ?, modified = ?, removed = ?, error_code = ?, error_message = ? WHERE id = ?`);
    try {
      const counts = await fn(fetch);
      finish.run('ok', counts?.added ?? 0, counts?.modified ?? 0, counts?.removed ?? 0, null, null, runId);
      return counts;
    } catch (err) {
      const known = err instanceof FeedError;
      const code = known ? err.code : 'SYNC_FAILED';
      const message = known ? err.message : 'Something went wrong while saving the update.';
      finish.run('error', 0, 0, 0, code, message, runId);
      db.prepare('UPDATE connections SET status = ?, last_error_code = ?, last_error_message = ? WHERE id = ?')
        .run(code === 'FEED_ACCESS' ? 'needs_reauth' : 'error', code, message, conn.id);
      throw err;
    }
  }

  /** Remembers every account the feed offers. New ones wait for the person's choice. */
  function noteAccounts(conn, accounts) {
    const save = db.prepare(
      `INSERT INTO feed_accounts (connection_id, provider_account_id, name, institution, currency, balance_cents, balance_date, guessed_kind)
       VALUES (@connectionId, @id, @name, @institution, @currency, @balance_cents, @balance_date, @guessed_kind)
       ON CONFLICT (connection_id, provider_account_id) DO UPDATE SET
         name = excluded.name, institution = excluded.institution, currency = excluded.currency,
         balance_cents = excluded.balance_cents, balance_date = excluded.balance_date, guessed_kind = excluded.guessed_kind`
    );
    const today = localDate(new Date(now()));
    for (const a of accounts) {
      const date = a.balance_time ? localDate(a.balance_time) : today;
      save.run({
        connectionId: conn.id, id: a.id, name: a.name, institution: a.institution, currency: a.currency,
        balance_cents: a.balance_cents, balance_date: date > today ? today : date, guessed_kind: a.guessed_kind,
      });
    }
  }

  function saveBalance(feed, account, available = null) {
    const cents = storedBalance(feed.balance_cents, account, feed.owed_is_positive === 1);
    if (cents == null || !feed.balance_date) return;
    // From here on the feed says what this day's balance was, so undoing an
    // older file import must not bring back the balance it replaced.
    db.prepare('DELETE FROM balance_entries WHERE account_id = ? AND as_of_date = ?').run(account.id, feed.balance_date);
    db.prepare(
      `INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, available_cents, currency) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (account_id, as_of_date) DO UPDATE SET current_cents = excluded.current_cents, available_cents = excluded.available_cents,
         currency = excluded.currency, recorded_at = datetime('now')`
    ).run(account.id, feed.balance_date, cents, account.type === 'depository' ? available : null, account.currency);
  }

  // -------------------------------------------------------------------------
  // Connecting and choosing accounts

  /** Accounts kept with bank files or by hand that a feed account could be. */
  const ownAccounts = () =>
    db
      .prepare(
        `SELECT a.id, a.name, a.nickname, a.mask, a.type, a.kind, a.currency, a.manual_institution AS institution, a.is_hidden, b.current_cents
           FROM accounts a
           LEFT JOIN balance_snapshots b ON b.account_id = a.id AND b.as_of_date = (SELECT MAX(as_of_date) FROM balance_snapshots WHERE account_id = a.id)
          WHERE a.connection_id IS NULL AND a.type IN ('depository', 'credit', 'loan', 'investment')
          ORDER BY a.manual_institution, a.name`
      )
      .all();

  const sameBank = (a, b) => {
    const words = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, '').split(' ').filter((w) => w.length > 2 && !['bank', 'the', 'credit', 'union', 'card'].includes(w));
    const other = new Set(words(b));
    return words(a).some((w) => other.has(w));
  };

  /** The account this one most likely is, or null. Last digits decide; without them, the bank and the exact balance. */
  function lookalike(feed, accounts) {
    const digits = lastDigits(feed.name);
    return accounts.find((a) => {
      if (a.currency !== feed.currency) return false;
      if (digits && a.mask) return a.mask.slice(-4) === digits && (!a.institution || !feed.institution || sameBank(a.institution, feed.institution));
      return Boolean(feed.balance_cents) && a.current_cents != null && Math.abs(a.current_cents) === Math.abs(feed.balance_cents) && sameBank(a.institution, feed.institution);
    }) ?? null;
  }

  /** Everything the connect screen shows. Never the secret. */
  function view() {
    const conn = available ? connection() : null;
    const base = {
      label: provider.label,
      links: provider.links,
      available,
      practice: mode === 'demo',
      connected: Boolean(conn && readSecret()),
      connection_id: conn?.id ?? null,
      kinds: FEED_KINDS.map((key) => ({ key, label: ACCOUNT_KINDS[key].label, owed: ACCOUNT_KINDS[key].kind === 'liability' })),
      accounts: [],
      own_accounts: [],
      error_help: conn?.last_error_code ? provider.explain(conn.last_error_code, conn.last_error_message) : null,
    };
    if (!conn) return base;
    const own = ownAccounts();
    const viaPlaid = db
      .prepare(
        `SELECT a.id, a.name, a.mask, a.currency, COALESCE(NULLIF(c.nickname, ''), c.institution_name) AS institution, b.current_cents
           FROM accounts a JOIN connections c ON c.id = a.connection_id
           LEFT JOIN balance_snapshots b ON b.account_id = a.id AND b.as_of_date = (SELECT MAX(as_of_date) FROM balance_snapshots WHERE account_id = a.id)
          WHERE c.provider <> ? AND c.environment = ?`
      )
      .all(source, environment);
    const added = new Map(db.prepare('SELECT id, name, nickname, type, subtype, kind FROM accounts WHERE connection_id = ?').all(conn.id).map((a) => [a.id, a]));
    const suggested = new Set();
    return {
      ...base,
      own_accounts: own.map((a) => ({ id: a.id, name: a.nickname || a.name, institution: a.institution, mask: a.mask, currency: a.currency, type: a.type })),
      accounts: feedAccounts(conn.id).map((f) => {
        const account = added.get(f.account_id);
        const waiting = f.choice === 'waiting';
        const mine = waiting ? lookalike(f, own.filter((a) => !suggested.has(a.id))) : null;
        if (mine) suggested.add(mine.id);
        const linked = waiting && !mine ? lookalike(f, viaPlaid) : null;
        const kind = account
          ? FEED_KINDS.find((k) => ACCOUNT_KINDS[k].type === account.type && ACCOUNT_KINDS[k].subtype === account.subtype) ?? FEED_KINDS.find((k) => ACCOUNT_KINDS[k].type === account.type) ?? 'other'
          : f.guessed_kind;
        return {
          id: f.id,
          choice: f.choice,
          name: account ? account.nickname || account.name : f.name,
          institution: f.institution,
          currency: f.currency,
          balance_cents: f.balance_cents,
          balance_date: f.balance_date,
          kind,
          // A card with a positive balance is nearly always a bank that sends what you owe that way.
          owed_is_positive: waiting ? f.balance_cents > 0 : f.owed_is_positive === 1,
          is_money: f.currency != null,
          matches_own: mine?.id ?? null,
          matches_plaid: linked?.name ?? null,
        };
      }),
    };
  }

  /** With a token: starts (or renews) the connection. Without one: looks again for accounts. */
  const connect = ({ token } = {}) =>
    inTurn(async () => {
      if (!available) throw new FeedError('PRACTICE_MODE', 'Practice mode only has made-up banks. Go back to your real data first, then connect here.', 409);
      if (token || !readSecret()) {
        saveSecret(await provider.claim(token));
        // The token is spent from here on, so the connection is kept even if listing its accounts fails below.
        db.prepare(
          `INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES (?, ?, ?, '')
           ON CONFLICT (provider, provider_item_id) DO UPDATE SET environment = excluded.environment, status = 'active', last_error_code = NULL, last_error_message = NULL`
        ).run(source, environment, source);
      }
      let conn = connection();
      if (!conn) {
        // The key outlived its connection, for example after restoring an older backup.
        db.prepare(`INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES (?, ?, ?, '')`).run(source, environment, source);
        conn = connection();
      }
      if (!requestsLeft(conn.id)) throw new FeedError('DAILY_LIMIT', limitMessage, 429);
      await logged(conn, async (fetch) => {
        const { accounts } = await fetch({ balancesOnly: true });
        db.transaction(() => noteAccounts(conn, accounts))();
        db.prepare(`UPDATE connections SET status = 'active', last_error_code = NULL, last_error_message = NULL WHERE id = ? AND last_error_code IS NOT 'FEED_BANK_SIGN_IN'`).run(conn.id);
      });
      return view();
    });

  function addOne(conn, feed, input) {
    if (!feed.currency) throw new SettingsError(`${feed.name} holds points or miles, not money, so it can't be added.`);
    let account;
    if (input.choice === 'existing') {
      account = ownAccounts().find((a) => a.id === Number(input.account_id));
      if (!account) throw new SettingsError(`Pick which of your accounts ${feed.name} is.`);
      if (account.currency !== feed.currency) throw new SettingsError(`${feed.name} is in ${feed.currency}, and the account you picked is in ${account.currency}.`);
      db.prepare(
        `UPDATE accounts SET connection_id = ?, provider_account_id = ?, manual_institution = COALESCE(NULLIF(manual_institution, ''), ?), updated_at = datetime('now') WHERE id = ?`
      ).run(conn.id, feed.provider_account_id, feed.institution, account.id);
    } else {
      const shape = FEED_KINDS.includes(input.kind) ? ACCOUNT_KINDS[input.kind] : null;
      if (!shape) throw new SettingsError(`Pick what kind of account ${feed.name} is.`);
      const id = db
        .prepare(
          `INSERT INTO accounts (connection_id, provider_account_id, name, mask, type, subtype, kind, currency, manual_institution)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(conn.id, feed.provider_account_id, feed.name, lastDigits(feed.name), shape.type, shape.subtype, shape.kind, feed.currency, feed.institution).lastInsertRowid;
      account = { id: Number(id), type: shape.type, kind: shape.kind, currency: feed.currency };
    }
    const owed = input.owed_is_positive === true ? 1 : 0;
    db.prepare(`UPDATE feed_accounts SET choice = 'added', account_id = ?, owed_is_positive = ?, history_done = 0 WHERE id = ?`).run(account.id, owed, feed.id);
    saveBalance({ ...feed, owed_is_positive: owed }, account);
  }

  /** Corrects the kind of an account that is already here, and the sign of the balances the feed gave it. */
  function changeOne(feed, input) {
    const shape = FEED_KINDS.includes(input.kind) ? ACCOUNT_KINDS[input.kind] : null;
    if (!shape) throw new SettingsError(`Pick what kind of account ${feed.name} is.`);
    const before = db.prepare('SELECT id, type, kind, currency FROM accounts WHERE id = ?').get(feed.account_id);
    if (!before) return;
    const owed = input.owed_is_positive === true;
    const after = { ...before, type: shape.type, kind: shape.kind };
    if (after.type !== before.type || after.kind !== before.kind) {
      db.prepare(`UPDATE accounts SET type = ?, subtype = ?, kind = ?, updated_at = datetime('now') WHERE id = ?`).run(shape.type, shape.subtype, shape.kind, before.id);
    }
    db.prepare('UPDATE feed_accounts SET owed_is_positive = ? WHERE id = ?').run(Number(owed), feed.id);
    const sign = (account, flipped) => Math.sign(storedBalance(1, account, flipped));
    if (sign(before, feed.owed_is_positive === 1) !== sign(after, owed)) {
      db.prepare('UPDATE balance_snapshots SET current_cents = 0 - current_cents WHERE account_id = ? AND as_of_date >= ? AND as_of_date <> ?')
        .run(before.id, feed.created_at.slice(0, 10), feed.balance_date);
    }
    saveBalance({ ...feed, owed_is_positive: Number(owed) }, after);
  }

  /**
   * `choices`: [{ id, choice: 'new' | 'existing' | 'skip', kind, account_id, owed_is_positive }].
   * All or nothing. Then fetches the transactions of whatever was added.
   */
  const choose = ({ accounts: choices } = {}) =>
    inTurn(async () => {
      const conn = connection();
      if (!conn) throw new FeedError('NOT_CONNECTED', `Connect ${provider.label} first.`, 409);
      if (!Array.isArray(choices) || !choices.length || choices.length > 500) throw new SettingsError('Choose what to do with each account.');
      const feeds = new Map(feedAccounts(conn.id).map((f) => [f.id, f]));
      db.transaction(() => {
        for (const input of choices) {
          const feed = feeds.get(Number(input?.id));
          if (!feed) throw new SettingsError('One of those accounts is no longer there. Reload the page and try again.');
          if (feed.choice === 'added') changeOne(feed, input);
          else if (input.choice === 'skip') db.prepare(`UPDATE feed_accounts SET choice = 'skipped' WHERE id = ?`).run(feed.id);
          else if (input.choice === 'new' || input.choice === 'existing') addOne(conn, feed, input);
          else throw new SettingsError(`Choose what to do with ${feed.name}.`);
        }
      })();
      const needsHistory = feedAccounts(conn.id).some((f) => f.choice === 'added' && !f.history_done);
      const result = needsHistory ? await syncNow({ force: true }) : null;
      return { ...view(), result };
    });

  // -------------------------------------------------------------------------
  // Syncing

  /** Fetches the date ranges needed, newest first, and joins their transactions. */
  async function fetchRanges(fetch, conn, { fullHistory, backfill, budget }) {
    const end = now() + DAY_MS;
    const size = provider.windowDays * DAY_MS;
    const lastSync = utcMs(conn.last_synced_at);
    const goBack = fullHistory || backfill || !Number.isFinite(lastSync);
    const wanted = goBack
      ? fullHistory ? FULL_WINDOWS : FIRST_WINDOWS
      : Math.min(FULL_WINDOWS, Math.max(1, Math.ceil((end - lastSync + OVERLAP_DAYS * DAY_MS) / size)));
    const oldest = goBack ? -Infinity : lastSync - OVERLAP_DAYS * DAY_MS;

    const byAccount = new Map();
    let first = null;
    let from = end;
    let empty = 0;
    for (let i = 0; i < Math.min(wanted, budget); i++) {
      const to = from;
      from = Math.max(to - size, oldest);
      const answer = await fetch({ from: new Date(from), to: new Date(to) });
      first ??= answer;
      let found = 0;
      for (const a of answer.accounts) {
        const all = byAccount.get(a.id) ?? new Map();
        for (const t of a.transactions) {
          if (!all.has(t.id)) all.set(t.id, t);
          found++;
        }
        byAccount.set(a.id, all);
      }
      // Two empty stretches in a row: the banks have nothing older.
      empty = found ? 0 : empty + 1;
      if (goBack && !fullHistory && empty >= 2) break;
    }
    return { ...first, transactions: byAccount, from: localDate(new Date(from)) };
  }

  async function syncNow({ fullHistory = false, force = false } = {}) {
    const conn = connection();
    if (!conn) return null;
    const added = feedAccounts(conn.id).filter((f) => f.choice === 'added');
    if (!added.length) return null;
    const quiet = { connectionId: conn.id, ok: true, accounts: added.length, added: 0, modified: 0, removed: 0 };
    if (!force && !fullHistory && conn.status === 'active' && now() - utcMs(conn.last_synced_at) < RECENT_MS) {
      return { ...quiet, note: `${provider.label} was checked a few minutes ago. Banks send it new data about once a day.` };
    }
    const budget = requestsLeft(conn.id);
    if (!budget) return { ...quiet, note: limitMessage };

    try {
      const counts = await logged(conn, async (fetch) => {
        const got = await fetchRanges(fetch, conn, { fullHistory, backfill: added.some((f) => !f.history_done), budget });
        const today = localDate(new Date(now()));
        // A problem that names no account could be about any of them.
        const incomplete = new Set(got.problems.map((p) => p.account_id));
        return db.transaction(() => {
          noteAccounts(conn, got.accounts);
          const totals = { added: 0, modified: 0, removed: 0 };
          for (const feed of feedAccounts(conn.id)) {
            const sent = got.accounts.find((a) => a.id === feed.provider_account_id);
            const account = sent && feed.choice === 'added' && db.prepare('SELECT id, type, kind, currency FROM accounts WHERE id = ?').get(feed.account_id);
            if (!account) continue;
            saveBalance(feed, account, sent.available_cents);
            const complete = !incomplete.has(sent.id) && !incomplete.has(null);
            if (sent.holdings && account.type === 'investment' && (sent.holdings.length || complete)) {
              replaceHoldings(db, account.id, source, sent.holdings.map((r) => ({ ...r, symbol: cleanSymbol(r.symbol), as_of_date: feed.balance_date ?? today })));
            }
            const c = saveTransactions(db, source, feed, account, [...(got.transactions.get(sent.id)?.values() ?? [])], {
              from: got.from, today, complete,
            });
            for (const k of Object.keys(totals)) totals[k] += c[k];
            db.prepare('UPDATE feed_accounts SET history_done = 1 WHERE id = ?').run(feed.id);
          }
          const signIn = [...new Set(got.problems.filter((p) => p.kind === 'sign_in').map((p) => p.name ?? 'A bank'))];
          const other = got.problems.find((p) => p.kind === 'other');
          const [status, code, message] = signIn.length
            ? ['needs_reauth', 'FEED_BANK_SIGN_IN', signIn.join(', ')]
            : other
              ? ['error', 'FEED_PARTIAL', other.name ? `${other.name}: ${other.message}` : other.message]
              : ['active', null, null];
          db.prepare('UPDATE connections SET status = ?, last_error_code = ?, last_error_message = ?, last_synced_at = ? WHERE id = ?')
            .run(status, code, message, new Date(now()).toISOString().replace('T', ' ').slice(0, 19), conn.id);
          return totals;
        })();
      });
      const waiting = feedAccounts(conn.id).filter((f) => f.choice === 'waiting').length;
      return { ...quiet, ...counts, ...(waiting ? { note: `${provider.label} has ${waiting === 1 ? 'a new account' : `${waiting} new accounts`} for you to look at in Banks & sync.` } : {}) };
    } catch (err) {
      const known = err instanceof FeedError;
      return {
        connectionId: conn.id, ok: false, status: err.code === 'FEED_ACCESS' ? 'needs_reauth' : 'error',
        errorCode: known ? err.code : 'SYNC_FAILED', error: known ? err.message : 'Something went wrong while saving the update.',
      };
    }
  }

  /** The same answer shape as syncAll() in sync.js, so callers can join the two lists. */
  const sync = ({ connectionId = null, fullHistory = false } = {}) =>
    inTurn(async () => {
      if (!available || (connectionId != null && connection()?.id !== Number(connectionId))) return [];
      const result = await syncNow({ fullHistory, force: connectionId != null });
      return result ? [result] : [];
    });

  /** Ends the connection here and forgets the key. SimpleFIN has no way for an app to cancel it there. */
  const remove = (connectionId, { keepHistory = true } = {}) =>
    inTurn(async () => {
      const conn = connection();
      if (!conn || conn.id !== Number(connectionId)) return null;
      const summary = detachConnection(db, conn, { keepHistory, institution: provider.label });
      saveSecret(null);
      return { ...summary, finish_at: provider.links.site };
    });

  return { view, connect, choose, sync, remove, owns: (connectionId) => connection()?.id === Number(connectionId) };
}

export function createBankFeedRoutes({ bankFeeds, isRemoteRequest, isRecentSignIn }) {
  const guarded = (handler) => async (req, res, next) => {
    if (isRemoteRequest?.(req) && !isRecentSignIn?.(req)) {
      return res.status(403).json({ code: 'REAUTH_REQUIRED', error: 'Please enter your password again to continue.' });
    }
    try {
      res.json(await handler(req.body ?? {}));
    } catch (err) {
      if (err instanceof FeedError) return res.status(err.status).json({ code: err.code, error: err.message });
      next(err);
    }
  };
  return (app) => {
    app.get('/api/setup/simplefin', (req, res) => res.json(bankFeeds.view()));
    app.post('/api/setup/simplefin/connect', guarded((body) => bankFeeds.connect({ token: body.token })));
    app.post('/api/setup/simplefin/accounts', guarded((body) => bankFeeds.choose({ accounts: body.accounts })));
  };
}
