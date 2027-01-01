/** Canary sweep inputs for who each account belongs to. Plants its own people and account. */
import { addFileAccount } from '../src/services/accounts.js';
import { addPeople } from '../src/services/people.js';

export function peopleRouteCases(db) {
  const [kept, removed] = addPeople(db, ['Canary One', 'Canary Two']);
  const account = addFileAccount(db, { name: 'Canary owned', kind: 'savings' });
  const missing = { failParams: { id: 999999 } };
  return {
    'POST /api/people': { expectedStatus: 201, body: { names: ['Canary Three'] }, failBody: { names: ['shared'] } },
    'POST /api/people/:id/update': { expectedStatus: 200, params: { id: kept.id }, body: { name: 'Canary Renamed' }, ...missing },
    'POST /api/people/:id/delete': { expectedStatus: 200, params: { id: removed.id }, body: {}, ...missing },
    'POST /api/accounts/:id/owner': { expectedStatus: 200, params: { id: account }, body: { owner: 'shared' }, ...missing },
  };
}
