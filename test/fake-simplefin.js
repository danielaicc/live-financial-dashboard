/**
 * An offline stand-in for SimpleFIN: answers the way its server does, from
 * made-up accounts, and counts every request. No test contacts the real one.
 */
export const FEED_SECRET = 'CANARY_FEED_SECRET_7h3k9m2q';
export const ACCESS_URL = `https://canaryuser:${FEED_SECRET}@beta-bridge.simplefin.org/simplefin`;
const CLAIM_URL = 'https://beta-bridge.simplefin.org/simplefin/claim/CANARY_CLAIM';
export const SETUP_TOKEN = btoa(CLAIM_URL);

export const epoch = (day) => Date.parse(`${day}T12:00:00Z`) / 1000;

export function feedTxn(id, day, amount, description, extra = {}) {
  return { id, posted: epoch(day), amount: String(amount), description, ...extra };
}

export function feedAccount(id, name, balance, transactions = [], extra = {}) {
  return { id, conn_id: 'C1', name, currency: 'USD', balance: String(balance), 'balance-date': epoch('2026-12-20'), transactions, ...extra };
}

const answer = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

export function createFakeSimpleFin({ accounts = [] } = {}) {
  const fake = {
    accounts,
    connections: [{ conn_id: 'C1', name: 'Pretend Bank', org_name: 'Pretend Bank' }],
    errlist: [],
    status: 200, // what /accounts answers with
    offline: false,
    claimed: false,
    requests: [], // every /accounts request
    async fetchImpl(url, options = {}) {
      if (fake.offline) throw new TypeError(`fetch failed for ${ACCESS_URL}`);
      const u = new URL(url);
      if (u.username || u.password) throw new Error('the access address must not be in the request address');
      if (u.href === CLAIM_URL && options.method === 'POST') {
        if (fake.claimed) return answer(403, 'Forbidden (was it already claimed?)');
        fake.claimed = true;
        return answer(200, ACCESS_URL);
      }
      if (u.pathname !== '/simplefin/accounts') return answer(404, 'Not found');
      const from = Number(u.searchParams.get('start-date') ?? 0);
      const to = Number(u.searchParams.get('end-date') ?? Infinity);
      const balancesOnly = u.searchParams.get('balances-only') === '1';
      fake.requests.push({ from, to, balancesOnly });
      if (options.headers.Authorization !== `Basic ${btoa(`canaryuser:${FEED_SECRET}`)}`) return answer(403, 'Forbidden');
      if (fake.status !== 200) return answer(fake.status, 'Forbidden');
      return answer(200, {
        errlist: fake.errlist,
        connections: fake.connections,
        accounts: fake.accounts.map((a) => ({
          ...a,
          transactions: balancesOnly ? [] : a.transactions.filter((t) => {
            const at = t.posted || t.transacted_at;
            return at >= from && at < to;
          }),
        })),
      });
    },
  };
  return fake;
}
