// Route cases for savings goals, shared by the tests that call every route.
export function goalRouteCases(db) {
  const seed = () => Number(db.prepare("INSERT INTO goals (name, target_cents, started_on) VALUES ('Seed', 1000, '2026-12-01')").run().lastInsertRowid);
  return {
    'GET /api/goals': { expectedStatus: 200 },
    'POST /api/goals': { expectedStatus: 201, body: { name: 'Trip', target: '500' }, failBody: { name: '' } },
    'POST /api/goals/:id/update': { expectedStatus: 200, params: { id: seed() }, failParams: { id: 999999 }, body: { add: '5' }, failBody: {} },
    'POST /api/goals/:id/delete': { expectedStatus: 200, params: { id: seed() }, failParams: { id: 999999 }, body: {}, failBody: {} },
  };
}
