/**
 * Loads the manual entries module (loans and gifts, e.g. a bill someone
 * paid for you) if it is installed, so the dashboard can include it.
 *
 * The module lives in src/services/manualEntries.js and owns its tables
 * (`manual_entries`, `manual_entry_repayments`). We only call its public
 * functions and never query those tables directly, so the two features stay
 * compatible as either one changes.
 *
 * Returns null when the feature is not installed yet.
 */
let cached;

export async function loadManualEntries() {
  if (cached !== undefined) return cached;
  try {
    const mod = await import('./manualEntries.js');
    cached =
      typeof mod.listManualEntries === 'function' && typeof mod.manualEntriesSummary === 'function' ? mod : null;
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    cached = null;
  }
  return cached;
}

/** True when the manual entries tables exist in this database. */
export function hasManualEntriesTable(db) {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'manual_entries'`).get());
}
