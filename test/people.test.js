import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { runTool, TOOLS } from '../src/mcp/core.js';
import { stripLabels } from '../src/mcp/untrusted.js';
import { addFileAccount, deleteFileAccount } from '../src/services/accounts.js';
import { resolveAccountIds } from '../src/services/accountSettings.js';
import { PORTABLE_TABLES, exportPortableSnapshot, restorePortableSnapshot } from '../src/services/backupPortable.js';
import * as manualEntries from '../src/services/manualEntries.js';
import { accountIdsOf, accountOwners, addPeople, deletePerson, listPeople, renamePerson, setAccountOwner } from '../src/services/people.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const ENV = 'production';

async function startApp(t, db) {
  const app = createApp({ db, plaid: createFakePlaid({ env: ENV }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path) => {
    const res = await fetch(base + path);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { base, get };
}

test('labels: one person, shared or none, and removing things leaves no loose ends', () => {
  const db = openDatabase(':memory:');
  const [card, joint, other] = ['Card', 'Joint', 'Other'].map((name) => addFileAccount(db, { name, kind: 'checking' }));
  const [ana, ben] = addPeople(db, ['  Ana ', 'Ben']);
  assert.equal(ana.name, 'Ana');
  for (const bad of ['', 'ana', 'Shared', 'not labelled', '12', 'x'.repeat(31), null]) assert.throws(() => addPeople(db, [bad]), /name|characters|already/, String(bad));
  assert.throws(() => addPeople(db, ['Cal', 'Ben']), /already/);
  assert.equal(listPeople(db).length, 2, 'all or none');
  assert.throws(() => renamePerson(db, ben.id, 'ANA'), /already/);
  assert.equal(renamePerson(db, 999, 'Zed'), false);

  setAccountOwner(db, card, ana.id);
  setAccountOwner(db, card, ben.id);
  setAccountOwner(db, joint, 'shared');
  assert.throws(() => setAccountOwner(db, card, 999), /Choose/);
  assert.equal(setAccountOwner(db, 999, 'shared'), false);
  assert.deepEqual(accountIdsOf(db, 'ben'), [card], 'by name');
  assert.deepEqual(accountIdsOf(db, String(ben.id)), [card], 'by id');
  assert.deepEqual(accountIdsOf(db, 'shared'), [joint]);
  assert.deepEqual(accountIdsOf(db, 'none'), [other]);
  assert.throws(() => accountIdsOf(db, 'Zed'), /Nobody called/);
  assert.deepEqual(resolveAccountIds(db, { accounts: [card, joint], person: 'shared' }), [joint], 'narrows a selection');
  assert.deepEqual(resolveAccountIds(db, { accounts: [card], person: ana.id }), [], 'nothing, not everything');

  deletePerson(db, ben.id);
  assert.deepEqual(accountIdsOf(db, 'none'), [card, other]);
  assert.notEqual(addPeople(db, ['Cal']).at(-1).id, ben.id, 'ids are never reused');
  deleteFileAccount(db, joint);
  assert.equal(accountOwners(db).size, 0);
  db.close();
});

test('labels are in encrypted backups', () => {
  const db = openDatabase(':memory:');
  const id = addFileAccount(db, { name: 'Card', kind: 'checking' });
  const [ana] = addPeople(db, ['Ana']);
  setAccountOwner(db, id, ana.id);
  for (const name of ['people', 'account_owners']) {
    const real = db.prepare(`SELECT name FROM pragma_table_info('${name}')`).pluck().all().sort();
    assert.deepEqual([...PORTABLE_TABLES.find((x) => x.name === name).columns].sort(), real);
  }
  const snapshot = exportPortableSnapshot(db);
  const copy = openDatabase(':memory:');
  restorePortableSnapshot(copy, snapshot);
  assert.deepEqual(accountOwners(copy), accountOwners(db));
  db.close();
  copy.close();
});

test('every page filters by person, and the parts add up to the whole', async (t) => {
  const db = openDatabase(':memory:');
  seedDemo(db, { environment: ENV });
  const loose = addFileAccount(db, { name: 'Loose change', kind: 'savings', balance: 50 });
  const { get } = await startApp(t, db);
  const people = [...listPeople(db).map((p) => String(p.id)), 'shared', 'none'];
  const sum = (list) => list.reduce((a, b) => a + b, 0);
  const each = async (path) => {
    const sep = path.includes('?') ? '&' : '?';
    const parts = [];
    for (const p of people) {
      const r = await get(`${path}${sep}person=${p}`);
      assert.equal(r.status, 200, `${path} ${p}`);
      parts.push(r.body);
    }
    return { all: (await get(path)).body, parts };
  };

  const ov = await each('/api/overview');
  const owed = manualEntries.manualEntriesSummary(db).loansOutstandingCents;
  assert.ok(owed > 0);
  const net = (o) => o.balance_sheet.net_worth_cents;
  assert.equal(sum(ov.parts.map(net)), net(ov.all) + owed, 'money owed to people is nobody\'s');
  assert.deepEqual(ov.all.by_person.map((p) => p.net_worth_cents), ov.parts.map(net), 'the split matches the filtered pages');
  assert.deepEqual(ov.parts.at(-1).accounts.map((a) => a.id), [loose]);
  assert.equal(sum(ov.parts.map((o) => o.rolling_30d.spending_cents)), ov.all.rolling_30d.spending_cents);

  const rep = await each('/api/report?from=2020-01-01&limit=5');
  assert.equal(sum(rep.parts.map((r) => r.page.total)), rep.all.page.total);
  const interest = await each('/api/interest');
  assert.equal(sum(interest.parts.map((r) => r.totals.total_cents)), interest.all.totals.total_cents);
  const loans = await each('/api/loans');
  assert.equal(sum(loans.parts.map((l) => l.totals.owed_cents)), loans.all.totals.owed_cents);
  const invested = await each('/api/investments');
  assert.ok(invested.all.total_cents > 0);
  assert.equal(sum(invested.parts.map((p) => p.total_cents)), invested.all.total_cents);
  const homes = await each('/api/properties');
  assert.deepEqual(homes.parts.map((h) => h.properties.length), [0, 0, 1, 0]);
  const history = await each('/api/balance-history');
  assert.equal(sum(history.parts.map((h) => h.points.at(-1)?.net_worth_cents ?? 0)), history.all.points.at(-1).net_worth_cents + owed);
  const soon = await each('/api/upcoming');
  for (const [i, part] of soon.parts.entries()) {
    const own = ov.parts[i].accounts.map((a) => a.id);
    assert.ok(part.items.every((x) => own.includes(x.account_id)), people[i]);
  }

  const payday = await each('/api/payday');
  assert.deepEqual(payday.parts.map((p) => p.state !== 'no_accounts'), [false, false, true, true]);
  assert.equal(payday.all.typed_payments_left_out, 0);
  assert.equal(payday.parts[2].typed_payments_left_out, 1);

  // Alerts: the card due soon is Sam's.
  const alerts = await each('/api/attention');
  const due = alerts.parts.map((a) => a.items.some((i) => i.kind === 'bill_due' && /Cash back card/.test(i.title)));
  assert.deepEqual(due, [false, true, false, false]);
  assert.ok(alerts.parts.every((a) => !a.items.some((i) => ['budget', 'goal'].includes(i.kind))));

  assert.equal((await get('/api/overview?person=999')).status, 400);
});

test('AI apps can ask about one person', () => {
  const db = openDatabase(':memory:');
  seedDemo(db, { environment: ENV });
  const call = (name, args = {}) => stripLabels(runTool(TOOLS.find((x) => x.name === name), args, { db, environment: ENV, manual: manualEntries }).structuredContent);
  const list = call('list_accounts');
  assert.equal(list.accounts.find((a) => a.nickname === 'Travel card').belongs_to, 'Alex');
  assert.deepEqual(list.by_person.map((p) => p.name), ['Alex', 'Sam', 'Shared']);
  assert.deepEqual(call('card_details', { person: 'sam' }).cards.map((c) => c.name), ['Cash back card']);
  assert.deepEqual(call('loan_payoff', { person: 'Sam' }).loans.map((l) => l.kind), ['auto']);
  assert.deepEqual(call('investments', { person: 'Sam' }).accounts, []);
  const totals = ['Alex', 'Sam', 'shared'].map((person) => call('report', { person }).summary.transaction_count);
  assert.equal(totals.reduce((a, b) => a + b), call('report').summary.transaction_count);
  db.close();
});

test('on a phone: name two people, label accounts, and see one person everywhere', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  seedDemo(db, { environment: ENV });
  for (const p of listPeople(db)) deletePerson(db, p.id);
  db.prepare('DELETE FROM account_owners').run();
  const { base } = await startApp(t, db);
  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  t.after(() => cdp.close());
  const text = (selector) => `(document.querySelector(${JSON.stringify(selector)})?.textContent ?? '')`;
  const who = (name) => cdp.evalJs(`[...document.querySelectorAll('#who-pick button')].find((b) => b.textContent === ${JSON.stringify(name)}).click()`);
  const open = (hash) => cdp.evalJs(`location.hash = ${JSON.stringify(hash)}`);
  const fitsScreen = async () => assert.equal(await cdp.evalJs('document.documentElement.scrollWidth > window.innerWidth'), false);

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `${base}/#/cards` });
  await cdp.waitFor(`document.querySelectorAll('#pp-names input').length === 2 && document.querySelector('#cd-accounts input') != null`);
  assert.equal(await cdp.evalJs(`document.getElementById('who-bar').hidden && document.querySelector('.owner-select') == null`), true, 'nothing extra before it is used');
  await cdp.evalJs(`(() => { const [a, b] = document.querySelectorAll('#pp-names input'); a.value = 'Ana'; b.value = 'Ben'; document.getElementById('pp-add').click(); })()`);
  await cdp.waitFor(`document.activeElement?.classList.contains('owner-select')`);
  await fitsScreen();

  const label = async (account, value) => {
    const selector = `.owner-select[aria-label="Who ${account} belongs to"]`;
    await cdp.evalJs(`(() => { const s = document.querySelector(${JSON.stringify(selector)}); s.value = [...s.options].find((o) => o.textContent === ${JSON.stringify(value)}).value; s.dispatchEvent(new Event('change')); })()`);
    await cdp.waitFor(`[...document.querySelectorAll('#toasts p')].some((p) => p.textContent.startsWith(${JSON.stringify(account)}))`);
  };
  await label('Travel card', 'Ana');
  await label('Cash back card', 'Ben');
  assert.equal(accountOwners(db).size, 2);

  await open('#/overview');
  await cdp.waitFor(`document.querySelectorAll('.who-split button').length === 4`);
  await who('Ben');
  await cdp.waitFor(`/Ben/.test(${text('#ov-balance')}) && /3,129/.test(${text('#ov-balance .balance-figure')})`);
  assert.equal(await cdp.evalJs(`document.querySelector('[data-widget="budget"]').hidden && document.querySelector('[data-widget="goals"]').hidden && document.querySelector('[data-widget="briefing"]').hidden`), true);
  await fitsScreen();

  await open('#/reports?range=last_12m');
  await cdp.waitFor(`document.querySelectorAll('#rp-accounts tr').length === 1 && /Cash back card/.test(${text('#rp-accounts')})`);
  assert.match(await cdp.evalJs(`document.getElementById('rp-csv').getAttribute('href')`), /person=\d+/);
  await open('#/budget');
  await cdp.waitFor(`/covers everyone/.test(${text('#who-note')}) && document.getElementById('who-pick').hidden`);
  await open('#/briefing');
  await cdp.waitFor(`/briefing covers everyone/.test(${text('#who-note')}) && document.getElementById('who-pick').hidden`);

  // A link to someone else's account shows it, rather than an empty page.
  const travel = db.prepare("SELECT id FROM accounts WHERE nickname = 'Travel card'").pluck().get();
  await open(`#/overview?scope=acct:${travel}`);
  await cdp.waitFor(`/Travel card/.test(${text('#ov-balance')}) && ${text('#who-pick .active')} === 'Everyone'`);
  await who('Ben');
  await cdp.waitFor(`location.hash === '#/overview' && /Ben/.test(${text('#ov-balance')})`);
  assert.deepEqual(cdp.getConsoleErrors(), []);
});
