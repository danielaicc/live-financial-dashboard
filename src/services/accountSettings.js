/**
 * Your own names and groupings for accounts: a short nickname per card
 * ("Travel card", "Joint checking") and groups ("Business cards", "Household").
 * Used by the web app's card picker, reports and the AI connector.
 */
import { accountIdsOf } from './people.js';

export class SettingsError extends Error {}

const GENERIC_NAMES = /^(credit card|card|checking|savings|account)$/i;

/**
 * The name to show for an account: your nickname if you set one, otherwise
 * the bank's name with the last 4 digits. Generic bank names like
 * "CREDIT CARD" get the bank's name in front so cards can be told apart.
 */
export function displayName(a) {
  if (a.nickname) return a.nickname;
  const name = (a.name || 'Account').trim();
  // "PREMIER SAVINGS" -> "Premier Savings"; "CREDIT CARD" -> "<Bank> Credit Card".
  const tidy = name === name.toUpperCase() ? titleCase(name) : name;
  const base = GENERIC_NAMES.test(name) && a.institution_name ? `${a.institution_name} ${tidy}` : tidy;
  return a.mask ? `${base} ••${a.mask}` : base;
}

// Title-case words, but keep short ones like IRA or HSA in capitals.
const titleCase = (s) => String(s).replace(/[A-Za-z]+/g, (w) => (w.length <= 3 ? w : w.charAt(0) + w.slice(1).toLowerCase()));

export function setNickname(db, accountId, nickname) {
  const value = nickname == null ? '' : String(nickname).trim();
  if (value.length > 40) throw new SettingsError('Keep the short name to 40 characters or fewer.');
  const res = db.prepare('UPDATE accounts SET nickname = ?, updated_at = datetime(\'now\') WHERE id = ?')
    .run(value || null, Number(accountId));
  return res.changes > 0;
}

export function setAccountHidden(db, accountId, hidden) {
  if (typeof hidden !== 'boolean') {
    throw new SettingsError('Specify whether to hide or show this account (hidden must be true or false).');
  }
  const res = db
    .prepare(`UPDATE accounts SET is_hidden = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(hidden ? 1 : 0, Number(accountId));
  return res.changes > 0;
}

export function listGroups(db) {
  const groups = db.prepare('SELECT id, name FROM account_groups ORDER BY name COLLATE NOCASE').all();
  const members = db.prepare('SELECT group_id, account_id FROM account_group_members').all();
  return groups.map((g) => ({
    ...g,
    account_ids: members.filter((m) => m.group_id === g.id).map((m) => m.account_id),
  }));
}

export function getGroup(db, id) {
  return listGroups(db).find((g) => g.id === Number(id)) ?? null;
}

function cleanGroupInput(db, { name, accountIds }) {
  const clean = String(name ?? '').trim();
  if (!clean) throw new SettingsError('Give the group a name.');
  if (clean.length > 40) throw new SettingsError('Keep the group name to 40 characters or fewer.');
  const ids = [...new Set((accountIds ?? []).map(Number).filter(Number.isInteger))];
  const known = new Set(db.prepare('SELECT id FROM accounts').pluck().all());
  for (const id of ids) if (!known.has(id)) throw new SettingsError(`No account with id ${id}.`);
  return { name: clean, ids };
}

export function saveGroup(db, { id, name, accountIds }) {
  const input = cleanGroupInput(db, { name, accountIds });
  return db.transaction(() => {
    let groupId = id == null ? null : Number(id);
    try {
      if (groupId == null) {
        groupId = db.prepare('INSERT INTO account_groups (name) VALUES (?)').run(input.name).lastInsertRowid;
      } else if (db.prepare('UPDATE account_groups SET name = ? WHERE id = ?').run(input.name, groupId).changes === 0) {
        return null;
      }
    } catch (err) {
      if (/UNIQUE/.test(err.message)) throw new SettingsError(`There is already a group called "${input.name}".`);
      throw err;
    }
    db.prepare('DELETE FROM account_group_members WHERE group_id = ?').run(groupId);
    const add = db.prepare('INSERT INTO account_group_members (group_id, account_id) VALUES (?, ?)');
    for (const accountId of input.ids) add.run(groupId, accountId);
    return getGroup(db, groupId);
  })();
}

export function deleteGroup(db, id) {
  return db.prepare('DELETE FROM account_groups WHERE id = ?').run(Number(id)).changes > 0;
}

/**
 * Turns a selection into a list of account ids, or null for "everything".
 * `accounts` is a list or comma string of ids; `group` a group id or name;
 * `scope` is 'all' | 'cards' | 'cash'. `person` (see people.js) then keeps
 * only the accounts of that selection with that label.
 */
export function resolveAccountIds(db, { accounts, group, scope, person } = {}) {
  let ids = null;
  const add = (list) => {
    ids = [...new Set([...(ids ?? []), ...list])];
  };
  if (accounts != null && accounts !== '') {
    const list = (Array.isArray(accounts) ? accounts : String(accounts).split(','))
      .map((x) => Number(String(x).trim()))
      .filter(Number.isInteger);
    add(list);
  }
  if (group != null && group !== '') {
    const g = /^\d+$/.test(String(group))
      ? getGroup(db, group)
      : listGroups(db).find((x) => x.name.toLowerCase() === String(group).trim().toLowerCase());
    if (!g) throw new SettingsError(`No group "${group}".`);
    add(g.account_ids);
  }
  if (scope === 'cards') add(db.prepare("SELECT id FROM accounts WHERE type = 'credit' AND is_hidden = 0").pluck().all());
  if (scope === 'cash') add(db.prepare("SELECT id FROM accounts WHERE type = 'depository' AND is_hidden = 0").pluck().all());
  if (person != null && person !== '') {
    const own = accountIdsOf(db, person);
    ids = ids ? ids.filter((id) => own.includes(id)) : own;
  }
  return ids;
}
