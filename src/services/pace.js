/**
 * This month's spending, day by day, next to a usual month: the average of up
 * to three full months before it. Counted exactly as in Reports (same
 * corrected transactions, refunds taken off, transfers left out).
 *
 * Plain SQL and no Node imports, so it runs on every runtime. Integer cents.
 */
import { CORRECTED_TRANSACTIONS, IS_SPENDING, VISIBLE_SQL, assertDate, monthRange, shiftMonth } from './classification.js';
import { mainCurrency } from './currency.js';
import { localDate } from './localDate.js';
import { accountsDetailed } from './reports.js';

const USUAL_MONTHS = 3;

/**
 * `days[i]` holds the running totals at the end of day i + 1: `spent_cents`
 * (null for days still to come) and `usual_cents` (null without a full month
 * of history). A shorter usual month keeps its total on the days it lacks.
 */
export function spendingPace(db, environment, { accountIds = null, today = localDate() } = {}) {
  assertDate(today, 'today');
  const month = today.slice(0, 7);
  const currency = mainCurrency(accountsDetailed(db, environment).filter((a) => !accountIds || accountIds.includes(a.id)));
  const only = accountIds ? `AND t.account_id IN (${accountIds.map(Number).join(',') || 'NULL'})` : '';
  const from = `${shiftMonth(month, -USUAL_MONTHS)}-01`;
  const where = `FROM ${CORRECTED_TRANSACTIONS} t JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id WHERE ${VISIBLE_SQL} AND a.currency = @currency ${only}`;
  const first = db.prepare(`SELECT MIN(t.date) ${where}`).pluck().get({ environment, currency });
  const perDay = new Map(db
    .prepare(`SELECT t.date, SUM(-t.amount_cents) AS cents ${where} AND ${IS_SPENDING} AND t.date >= @from AND t.date <= @today GROUP BY t.date`)
    .all({ environment, currency, from, today }).map((r) => [r.date, r.cents]));

  // The running total of one month at the end of each day, 31 long.
  const running = (m) => {
    let total = 0;
    return Array.from({ length: 31 }, (_, i) => (total += perDay.get(`${m}-${String(i + 1).padStart(2, '0')}`) ?? 0));
  };
  const months = Array.from({ length: USUAL_MONTHS }, (_, i) => shiftMonth(month, -1 - i)).filter((m) => first && first <= `${m}-07`);
  const usual = months.map(running);
  const now = running(month);
  const day = Number(today.slice(8));
  const length = Number(monthRange(month).to.slice(8));
  const days = Array.from({ length }, (_, i) => ({
    date: `${month}-${String(i + 1).padStart(2, '0')}`,
    spent_cents: i < day ? now[i] : null,
    // The last day stands for the whole month, whichever is longer.
    usual_cents: months.length ? Math.round(usual.reduce((s, u) => s + u[i === length - 1 ? 30 : i], 0) / months.length) : null,
  }));
  return {
    month, today, currency, usual_month_count: months.length, days,
    spent_cents: now[day - 1],
    usual_by_now_cents: days[day - 1].usual_cents,
    usual_month_cents: days.at(-1).usual_cents,
  };
}
