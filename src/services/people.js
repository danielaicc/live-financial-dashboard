/**
 * Yours, mine, ours: who each account belongs to. An account is one person's,
 * shared, or not labelled. These are labels for filtering, not logins: anyone
 * who can open the dashboard sees everything.
 *
 * A "person" in a filter is a person's id or name, `shared` or `none` (not
 * labelled). Every account is in exactly one of them, so they add up to the
 * whole. Runs on Node, Cloudflare and in the browser demo.
 */
import { SettingsError } from './accountSettings.js';

export const SHARED = 'shared';
export const NOT_LABELLED = 'none';
export const SHARED_NAME = 'Shared';
export const NOT_LABELLED_NAME = 'Not labelled';

const MAX_PEOPLE = 12;
// Words the filter and the menus already use for something else.
const TAKEN = new Set([SHARED, NOT_LABELLED, NOT_LABELLED_NAME.toLowerCase(), 'everyone', 'ours']);

export const listPeople = (db) => db.prepare('SELECT id, name FROM people ORDER BY id').all();

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!name) throw new SettingsError('Type a name.');
  if (name.length > 30) throw new SettingsError('Keep the name to 30 characters or fewer.');
  if (/^\d+$/.test(name) || TAKEN.has(name.toLowerCase())) throw new SettingsError(`"${name}" can't be used as a name. Try another.`);
  return name;
}

function uniqueName(name, run) {
  try {
    return run();
  } catch (err) {
    if (/UNIQUE/.test(err.message)) throw new SettingsError(`There is already someone called "${name}".`);
    throw err;
  }
}

/** Adds one person, or several at once: all of them or none. */
export function addPeople(db, names) {
  if (!Array.isArray(names) || !names.length) throw new SettingsError('Type a name.');
  return db.transaction(() => {
    for (const value of names) {
      const name = cleanName(value);
      if (listPeople(db).length >= MAX_PEOPLE) throw new SettingsError(`You can add up to ${MAX_PEOPLE} people.`);
      uniqueName(name, () => db.prepare('INSERT INTO people (name) VALUES (?)').run(name));
    }
    return listPeople(db);
  })();
}

export function renamePerson(db, id, value) {
  const name = cleanName(value);
  return uniqueName(name, () => db.prepare('UPDATE people SET name = ? WHERE id = ?').run(name, Number(id))).changes > 0;
}

/** Removes a person. Their accounts stay, without a label. */
export const deletePerson = (db, id) => db.prepare('DELETE FROM people WHERE id = ?').run(Number(id)).changes > 0;

/** `owner` is a person's id, 'shared', or null for no label. Returns false if there is no such account. */
export function setAccountOwner(db, accountId, owner) {
  const id = Number(accountId);
  if (!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(id)) return false;
  if (owner == null || owner === '') {
    db.prepare('DELETE FROM account_owners WHERE account_id = ?').run(id);
    return true;
  }
  const person = owner === SHARED ? null : Number(owner);
  if (person !== null && !db.prepare('SELECT 1 FROM people WHERE id = ?').get(person)) {
    throw new SettingsError('Choose who the account belongs to.');
  }
  db.prepare(`INSERT INTO account_owners (account_id, person_id) VALUES (?, ?)
    ON CONFLICT (account_id) DO UPDATE SET person_id = excluded.person_id`).run(id, person);
  return true;
}

/** Map of account id -> { key, name }, for the accounts with a label. */
export function accountOwners(db) {
  return new Map(
    db.prepare('SELECT o.account_id, p.id, p.name FROM account_owners o LEFT JOIN people p ON p.id = o.person_id').all()
      .map((r) => [r.account_id, r.id == null ? { key: SHARED, name: SHARED_NAME } : { key: String(r.id), name: r.name }])
  );
}

/** Every label in use order: each person, shared, then not labelled. */
export const ownerLabels = (db) => [
  ...listPeople(db).map((p) => ({ key: String(p.id), name: p.name })),
  { key: SHARED, name: SHARED_NAME },
  { key: NOT_LABELLED, name: NOT_LABELLED_NAME },
];

/** The ids of the accounts behind one label. `person` is an id, a name, 'shared' or 'none'. */
export function accountIdsOf(db, person) {
  const asked = String(person).trim().toLowerCase();
  const label = ownerLabels(db).find((l) => l.key === asked || l.name.toLowerCase() === asked);
  if (!label) throw new SettingsError(`Nobody called "${String(person).slice(0, 40)}" is in your household. Reload the page and try again.`);
  const owners = accountOwners(db);
  return db.prepare('SELECT id FROM accounts').pluck().all().filter((id) => (owners.get(id)?.key ?? NOT_LABELLED) === label.key);
}
