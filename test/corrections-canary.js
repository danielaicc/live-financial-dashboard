/**
 * Canary sweep inputs for the routes that fix categories, names and notes and
 * keep hand-typed transactions. Plants its own rows so every route can succeed.
 */
import { allowSuggestions, suggestChanges, waitingSuggestions } from '../src/services/suggestions.js';
import { addTransaction, correctTransaction, listChanges, listRules, saveRule } from '../src/services/corrections.js';

const GROCERIES = 'FOOD_AND_DRINK_GROCERIES';

export function correctionRouteCases(db, environment = 'production') {
  const typed = (description) =>
    addTransaction(db, environment, { date: '2026-12-02', amount: '12.50', description }).id;
  const rule = (match_value) => saveRule(db, { match_field: 'description', match_value, category: GROCERIES }).rule.id;
  const toFix = typed('Canary market');
  const toDelete = typed('Canary stall');
  correctTransaction(db, environment, typed('Canary fair'), { category: GROCERIES });
  const changeId = listChanges(db)[0].id;
  const toKeep = rule('canary kept rule');
  const toRemove = rule('canary removed rule');
  const newRule = { match_field: 'description', match_value: 'canary market', category: GROCERIES };
  const suggested = typed('Canary suggested');
  allowSuggestions(db, true);
  for (const note of ['Canary yes', 'Canary no']) suggestChanges(db, environment, { changes: [{ id: suggested, note }], app: 'Canary app' });
  const [toDismiss, toApprove] = waitingSuggestions(db).map((s) => s.id);
  const missing = { failParams: { id: 999999 } };

  return {
    'GET /api/corrections': { expectedStatus: 200 },
    'POST /api/corrections/confirm': { expectedStatus: 200, body: { transaction_ids: [toFix] } },
    'POST /api/corrections/:id/undo': { expectedStatus: 200, params: { id: changeId }, body: {} },
    'GET /api/suggestions': { expectedStatus: 200 },
    'POST /api/suggestions/:id/approve': { expectedStatus: 200, params: { id: toApprove }, body: { transaction_ids: [suggested] } },
    'POST /api/suggestions/:id/dismiss': { expectedStatus: 200, params: { id: toDismiss }, body: {} },
    'POST /api/category-rules': { expectedStatus: 201, body: newRule },
    'POST /api/category-rules/preview': { expectedStatus: 200, body: newRule },
    'POST /api/category-rules/order': {
      expectedStatus: 200,
      // Read when used: the sweep has added a rule by then, and the order must name every rule.
      get body() {
        return { ids: listRules(db).map((r) => r.id).reverse() };
      },
    },
    'POST /api/category-rules/:id/update': {
      expectedStatus: 200,
      params: { id: toKeep },
      body: { ...newRule, match_value: 'canary renamed rule' },
    },
    'POST /api/category-rules/:id/delete': { expectedStatus: 200, params: { id: toRemove }, body: {} },
    'POST /api/transactions': {
      expectedStatus: 201,
      body: { date: '2026-12-03', amount: '8', description: 'Canary cash' },
    },
    'POST /api/transactions/correct': { expectedStatus: 200, body: { transaction_ids: [toFix], category: GROCERIES } },
    'GET /api/transactions/:id': { expectedStatus: 200, params: { id: toFix }, ...missing },
    'POST /api/transactions/:id/correct': { expectedStatus: 200, params: { id: toFix }, body: { note: 'Canary note' } },
    'POST /api/transactions/:id/reset-category': { expectedStatus: 200, params: { id: toFix }, body: {} },
    'POST /api/transactions/:id/update': { expectedStatus: 200, params: { id: toFix }, body: { amount: '9' } },
    'POST /api/transactions/:id/delete': { expectedStatus: 200, params: { id: toDelete }, body: {} },
  };
}
