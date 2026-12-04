/**
 * Plaid setup wizard service and optional Express route group (PR-06,
 * plaid-wizard.md, architecture D6, D7, D9, D12).
 *
 * Security boundary (D6):
 * - Never imports anything from `src/settings/` and never reads raw stored
 *   secrets; the runtime supplies narrow, secret-free callbacks.
 * - Every return value is safe to send to a browser (no secrets, link tokens,
 *   public tokens, or access tokens).
 * - Every setup route sets `Cache-Control: no-store` and registers with
 *   `app.get` / `app.post` only (D12).
 */
import { PlaidApiError } from './client.js';
import { PLAID_LINKS, explainPlaidError, parseInvalidProducts } from './errors.js';
import { requireRecentSignIn } from '../webAuth.js';

const KEY_CHECK_WINDOW_MS = 10 * 60 * 1000;
const KEY_CHECK_MAX_ATTEMPTS = 6;
const DEFAULT_SELF_TEST_TIMEOUT_MS = 30_000;
const SANDBOX_TEST_INSTITUTION_ID = 'ins_109508';
const VALID_EXPECT = new Set(['sandbox', 'production']);
const VALID_PLANS = new Set(['trial', 'paid']);
const VALID_MODES = new Set(['real', 'sandbox']);
const VALID_REMOVE = new Set(['sandbox', 'production', 'all']);
const VALID_LINK_MODES = new Set(['auto', 'hosted', 'embedded']);
const VALID_BACKUPS = new Set(['made', 'skipped']);
const MAX_KEY_LENGTH = 200;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Trims whitespace and matching surrounding single/double quotes, then validates
 * against empty values, length > 200, and control characters. Never rejects on
 * format or character set (plaid-wizard.md).
 */
export function cleanKeyValue(raw, fieldLabel) {
  if (typeof raw !== 'string') {
    return { ok: false, error: `${fieldLabel} is required.` };
  }
  let v = raw.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  if (!v) return { ok: false, error: `${fieldLabel} cannot be empty.` };
  if (v.length > MAX_KEY_LENGTH) {
    return { ok: false, error: `${fieldLabel} is too long (maximum ${MAX_KEY_LENGTH} characters).` };
  }
  if (CONTROL_CHAR_RE.test(v)) {
    return { ok: false, error: `${fieldLabel} contains invalid characters.` };
  }
  return { ok: true, value: v };
}

function looksSwapped(clientId, secret) {
  return (
    clientId.length === 30 &&
    secret.length === 24 &&
    /^[0-9a-f]+$/i.test(clientId) &&
    /^[0-9a-f]+$/i.test(secret)
  );
}

function validateRedirectUri(raw) {
  if (raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Redirect address must be an https:// URL or null.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Redirect address must be a valid https:// URL.' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'Redirect address must start with https://.' };
  }
  if (url.search || url.hash) {
    return { ok: false, error: 'Redirect address must not include a query string or fragment.' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Redirect address must not include credentials.' };
  }
  return { ok: true, value: trimmed };
}

function computeNextStep({ managedBy, keys, liveSince }) {
  if (managedBy === 'environment') return 'done';
  if (liveSince) return 'done';
  if (keys.production.saved && keys.production.verifiedAt) return 'go_live';
  if (keys.sandbox.saved && keys.sandbox.verifiedAt) return 'enter_production_secret';
  return 'enter_keys';
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new PlaidApiError('PLAID_UNREACHABLE', 'The self-test timed out after 30 seconds.', 'TIMEOUT'));
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Creates the Plaid setup service. All callbacks are supplied by `src/runtime.js`
 * so this module never touches the settings store directly (architecture D6).
 */
export function createPlaidSetupService({
  getSnapshot,
  inspectKeysState,
  resolveEffectiveClientId,
  createTempPlaidClient,
  createSavedSandboxClient,
  mutateAndReload,
  markSandboxVerified,
  createManualBackup,
  now = () => Date.now(),
  selfTestTimeoutMs = DEFAULT_SELF_TEST_TIMEOUT_MS,
}) {
  // App-wide sliding window for key checks (at most 6 per 10 minutes).
  const keyCheckTimestamps = [];

  function checkKeyRateLimit() {
    const ts = now();
    const cutoff = ts - KEY_CHECK_WINDOW_MS;
    while (keyCheckTimestamps.length && keyCheckTimestamps[0] <= cutoff) {
      keyCheckTimestamps.shift();
    }
    if (keyCheckTimestamps.length >= KEY_CHECK_MAX_ATTEMPTS) {
      const oldest = keyCheckTimestamps[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + KEY_CHECK_WINDOW_MS - ts) / 1000));
      return { allowed: false, retryAfterSeconds };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function recordKeyCheck() {
    keyCheckTimestamps.push(now());
  }

  function getStatus() {
    const snap = getSnapshot();
    const nextStep = computeNextStep({
      managedBy: snap.managedBy,
      keys: snap.keys,
      liveSince: snap.liveSince,
    });
    return {
      managedBy: snap.managedBy,
      lockedReason: snap.lockedReason,
      mode: snap.mode,
      plaidEnabled: snap.plaidEnabled,
      clientIdHint: snap.clientIdHint,
      keys: snap.keys,
      products: snap.products,
      plan: snap.plan,
      liveSince: snap.liveSince,
      connections: {
        used: snap.connectionsUsed,
        limit: snap.connectionLimit,
        pending: 0,
      },
      advanced: {
        linkMode: snap.advanced.linkMode,
        linkModeManagedBy: snap.advanced.linkModeManagedBy,
        redirectUri: snap.advanced.redirectUri,
        redirectUriManagedBy: snap.advanced.redirectUriManagedBy,
        redirectUriToRegister: snap.advanced.redirectUriToRegister,
      },
      nextStep,
      links: { ...PLAID_LINKS },
    };
  }

  function refuseIfEnvManaged() {
    const snap = getSnapshot();
    if (snap.managedBy === 'environment') {
      return {
        statusCode: 409,
        body: {
          ok: false,
          code: 'MANAGED_BY_ENVIRONMENT',
          error: snap.lockedReason || 'Your Plaid keys are managed by the environment.',
        },
      };
    }
    return null;
  }

  /**
   * Checks whether `POST /api/setup/plaid/keys` needs a recent remote sign-in (D9).
   * Filling an empty slot does not; overwriting a saved secret or changing client_id does.
   */
  function needsStepUpForKeys({ clientId, expect }) {
    if (!VALID_EXPECT.has(expect)) return false;
    let candidateClientId = null;
    if (typeof clientId === 'string' && clientId.trim()) {
      const cleaned = cleanKeyValue(clientId, 'client_id');
      if (cleaned.ok) candidateClientId = cleaned.value;
    }
    const info = inspectKeysState({ candidateClientId, expect });
    return Boolean(info.slotOccupied || info.clientChanged);
  }

  /**
   * Runs the 4-step Sandbox self-test entirely on the server without writing to
   * any database (plaid-wizard.md). Always attempts `/item/remove` in `finally`.
   */
  async function executeSelfTest(client) {
    const checks = [];
    let accessToken = null;
    let failedErr = null;
    let testBankOk = false;
    let readAccountsOk = false;
    let cleanUpAttempted = false;
    let cleanUpOk = false;
    let accountCount = null;

    const runCore = async () => {
      const { publicToken } = await client.createSandboxPublicToken(SANDBOX_TEST_INSTITUTION_ID, ['transactions']);
      const exchanged = await client.exchangePublicToken(publicToken);
      accessToken = exchanged.accessToken;
      testBankOk = true;

      const accounts = await client.getAccounts(accessToken);
      accountCount = Array.isArray(accounts) ? accounts.length : 0;
      readAccountsOk = true;
    };

    try {
      await withTimeout(runCore(), selfTestTimeoutMs);
    } catch (err) {
      failedErr = err;
    } finally {
      if (accessToken) {
        cleanUpAttempted = true;
        try {
          await client.removeItem(accessToken);
          cleanUpOk = true;
        } catch (err) {
          cleanUpOk = false;
          if (!failedErr) failedErr = err;
        }
      }
    }

    checks.push({ id: 'test_bank', ok: testBankOk });
    if (testBankOk) {
      checks.push({
        id: 'read_accounts',
        ok: readAccountsOk,
        ...(readAccountsOk
          ? { detail: `${accountCount} test account${accountCount === 1 ? '' : 's'}` }
          : {}),
      });
    } else {
      checks.push({ id: 'read_accounts', ok: false });
    }
    checks.push({
      id: 'clean_up',
      ok: cleanUpAttempted ? cleanUpOk : false,
    });

    const ok = testBankOk && readAccountsOk && cleanUpOk;
    const code = failedErr instanceof PlaidApiError ? failedErr.code : 'PLAID_ERROR';
    const help = ok
      ? null
      : explainPlaidError(code, { message: failedErr instanceof PlaidApiError ? failedErr.message : '' });
    return { ok, checks, code: ok ? null : code, help };
  }

  async function runSelfTest() {
    const envRefusal = refuseIfEnvManaged();
    if (envRefusal) return envRefusal;

    const client = createSavedSandboxClient();
    if (!client) {
      return {
        statusCode: 409,
        body: {
          ok: false,
          outcome: 'SANDBOX_KEYS_REQUIRED',
          error: 'Save your Sandbox keys first.',
          status: getStatus(),
        },
      };
    }

    const res = await executeSelfTest(client);
    if (res.ok) {
      markSandboxVerified(new Date(now()).toISOString());
      return {
        statusCode: 200,
        body: {
          ok: true,
          checks: res.checks,
          status: getStatus(),
        },
      };
    }
    return {
      statusCode: 422,
      body: {
        ok: false,
        outcome: 'SELF_TEST_FAILED',
        checks: res.checks,
        help: res.help,
        status: getStatus(),
      },
    };
  }

  /**
   * Probes `(clientId, secret)` against `expect` using `/link/token/create`,
   * handling every row of the plaid-wizard.md key-check table.
   */
  async function verifyKeyPair(clientId, secret, expect) {
    const client = createTempPlaidClient({ clientId, secret, env: expect });
    try {
      await client.createLinkToken({ includeLiabilities: true });
      return {
        ok: true,
        outcome: 'VALID',
        products: { transactions: 'ok', liabilities: 'ok' },
      };
    } catch (err) {
      if (!(err instanceof PlaidApiError)) {
        return {
          ok: false,
          outcome: 'PLAID_ERROR',
          code: 'PLAID_ERROR',
          help: explainPlaidError('PLAID_ERROR'),
        };
      }

      if (err.code === 'INVALID_PRODUCT') {
        const missing = parseInvalidProducts(err.message);
        if (missing.length === 1 && missing[0] === 'liabilities') {
          try {
            await client.createLinkToken({ includeLiabilities: false });
            return {
              ok: true,
              outcome: 'VALID_WITHOUT_CARD_DETAILS',
              products: { transactions: 'ok', liabilities: 'missing' },
              help: {
                title: 'Saved without credit card details (Liabilities)',
                action:
                  'Interest rates and due dates will be missing until you turn on Liabilities in your Plaid Dashboard.',
                link: PLAID_LINKS.overview,
              },
            };
          } catch (retryErr) {
            const retryCode = retryErr instanceof PlaidApiError ? retryErr.code : 'PLAID_ERROR';
            return {
              ok: false,
              outcome: retryCode === 'PLAID_UNREACHABLE' ? 'PLAID_UNREACHABLE' : 'PLAID_ERROR',
              code: retryCode,
              ...(retryErr instanceof PlaidApiError && retryErr.request_id
                ? { request_id: retryErr.request_id }
                : {}),
              help: explainPlaidError(retryCode, {
                message: retryErr instanceof PlaidApiError ? retryErr.message : '',
              }),
            };
          }
        }
        if (missing.includes('transactions')) {
          return {
            ok: false,
            outcome: 'TRANSACTIONS_NOT_ENABLED',
            help: {
              title: 'Transactions is not turned on for your Plaid account',
              action: 'Turn on Transactions in your Plaid Dashboard, then try again.',
              link: PLAID_LINKS.overview,
            },
          };
        }
        return {
          ok: false,
          outcome: 'PLAID_ERROR',
          code: err.code,
          ...(err.request_id ? { request_id: err.request_id } : {}),
          help: explainPlaidError(err.code, { message: err.message }),
        };
      }

      if (err.code === 'INVALID_API_KEYS') {
        const otherEnv = expect === 'sandbox' ? 'production' : 'sandbox';
        const otherClient = createTempPlaidClient({ clientId, secret, env: otherEnv });
        let acceptedInOther = false;
        try {
          await otherClient.createLinkToken({ includeLiabilities: true });
          acceptedInOther = true;
        } catch (otherErr) {
          if (otherErr instanceof PlaidApiError && otherErr.code === 'INVALID_PRODUCT') {
            // INVALID_PRODUCT means Plaid accepted the keys for that environment.
            acceptedInOther = true;
          }
        }
        if (acceptedInOther) {
          const otherLabel = otherEnv === 'production' ? 'Production' : 'Sandbox';
          const expectedLabel = expect === 'production' ? 'Production' : 'Sandbox';
          return {
            ok: false,
            outcome: 'SECRET_IS_FOR_OTHER_ENVIRONMENT',
            help: {
              title: `That is your ${otherLabel} secret`,
              action: `This step needs the one labelled ${expectedLabel}.`,
              link: PLAID_LINKS.keys,
            },
          };
        }
        const swapped = looksSwapped(clientId, secret);
        return {
          ok: false,
          outcome: 'KEYS_NOT_RECOGNISED',
          help: {
            title: 'Plaid did not recognise those keys',
            action: swapped
              ? 'It looks like client_id and secret may be swapped. Check both values on your Plaid keys page and try again.'
              : 'Copy your client_id and secret again from your Plaid keys page and check nothing was cut off.',
            link: PLAID_LINKS.keys,
          },
        };
      }

      if (err.code === 'UNAUTHORIZED_ENVIRONMENT' && expect === 'production') {
        return {
          ok: false,
          outcome: 'PRODUCTION_NOT_APPROVED_YET',
          help: {
            title: 'Your Plaid account is not approved for real banks yet',
            action: 'Finish the Trial plan application on Plaid. When approved, a Production secret appears on your keys page.',
            link: PLAID_LINKS.trial,
          },
        };
      }

      if (err.code === 'PLAID_UNREACHABLE') {
        return {
          ok: false,
          outcome: 'PLAID_UNREACHABLE',
          help: explainPlaidError('PLAID_UNREACHABLE'),
        };
      }

      if (err.code === 'RATE_LIMIT_EXCEEDED') {
        return {
          ok: false,
          outcome: 'TRY_AGAIN_LATER',
          help: explainPlaidError('RATE_LIMIT_EXCEEDED'),
        };
      }

      return {
        ok: false,
        outcome: 'PLAID_ERROR',
        code: err.code,
        ...(err.request_id ? { request_id: err.request_id } : {}),
        help: explainPlaidError(err.code, { message: err.message }),
      };
    }
  }

  async function saveKeys({ clientId, secret, expect, confirm }) {
    const envRefusal = refuseIfEnvManaged();
    if (envRefusal) return envRefusal;

    if (!VALID_EXPECT.has(expect)) {
      return {
        statusCode: 400,
        body: { ok: false, outcome: 'INVALID_INPUT', error: 'expect must be "sandbox" or "production".' },
      };
    }

    const secretCheck = cleanKeyValue(secret, 'secret');
    if (!secretCheck.ok) {
      return {
        statusCode: 400,
        body: { ok: false, outcome: 'INVALID_INPUT', error: secretCheck.error },
      };
    }

    let effectiveClientId;
    const clientIdProvided = clientId !== undefined && clientId !== null && String(clientId).trim() !== '';
    if (clientIdProvided) {
      const idCheck = cleanKeyValue(clientId, 'client_id');
      if (!idCheck.ok) {
        return {
          statusCode: 400,
          body: { ok: false, outcome: 'INVALID_INPUT', error: idCheck.error },
        };
      }
      effectiveClientId = idCheck.value;
    } else if (expect === 'production') {
      effectiveClientId = resolveEffectiveClientId();
      if (!effectiveClientId) {
        return {
          statusCode: 400,
          body: { ok: false, outcome: 'INVALID_INPUT', error: 'client_id is required.' },
        };
      }
    } else {
      return {
        statusCode: 400,
        body: { ok: false, outcome: 'INVALID_INPUT', error: 'client_id is required.' },
      };
    }

    const keyState = inspectKeysState({ candidateClientId: effectiveClientId, expect });
    if (keyState.hasOtherAccountProductionConnections && confirm !== 'REPLACE') {
      return {
        statusCode: 409,
        body: {
          ok: false,
          outcome: 'KEYS_BELONG_TO_ANOTHER_ACCOUNT',
          code: 'KEYS_BELONG_TO_ANOTHER_ACCOUNT',
          error: 'Existing real bank connections were made with a different Plaid account.',
          help: {
            title: 'These keys belong to a different Plaid account',
            action:
              'Your existing real bank connections only work with the keys they were made with. Send confirm: "REPLACE" to switch Plaid accounts.',
          },
        },
      };
    }

    const rate = checkKeyRateLimit();
    if (!rate.allowed) {
      return {
        statusCode: 429,
        headers: { 'Retry-After': String(rate.retryAfterSeconds) },
        body: {
          ok: false,
          outcome: 'TRY_AGAIN_LATER',
          retryAfterSeconds: rate.retryAfterSeconds,
          error: `Too many key checks. Wait ${rate.retryAfterSeconds} seconds and try again.`,
          help: {
            title: 'Too many key checks',
            action: `Wait ${rate.retryAfterSeconds} seconds and try again.`,
          },
        },
      };
    }
    recordKeyCheck();

    const verification = await verifyKeyPair(effectiveClientId, secretCheck.value, expect);
    if (!verification.ok) {
      return {
        statusCode: 422,
        body: {
          ok: false,
          outcome: verification.outcome,
          ...(verification.code ? { code: verification.code } : {}),
          ...(verification.request_id ? { request_id: verification.request_id } : {}),
          help: verification.help,
        },
      };
    }

    const otherEnv = expect === 'sandbox' ? 'production' : 'sandbox';
    const cleared = [];
    const verifiedAtIso = new Date(now()).toISOString();

    try {
      await mutateAndReload((s) => {
        const previousClientId = s.plaid.clientId;
        const changingAccount = Boolean(previousClientId && previousClientId !== effectiveClientId);
        if (changingAccount) {
          if (s.plaid.secrets[otherEnv]) cleared.push(`${otherEnv}_secret`);
          s.plaid.secrets[otherEnv] = null;
          s.plaid.verifiedAt[otherEnv] = null;
          s.plaid.products[otherEnv] = { transactions: 'unknown', liabilities: 'unknown' };
          if (otherEnv === 'production' && s.plaid.liveSince) {
            s.plaid.liveSince = null;
            cleared.push('live_since');
          }
        }
        s.plaid.clientId = effectiveClientId;
        s.plaid.secrets[expect] = secretCheck.value;
        s.plaid.products[expect] = { ...verification.products };
        if (expect === 'production') {
          s.plaid.verifiedAt.production = verifiedAtIso;
        } else {
          // Sandbox verification timestamp is set once the automatic self-test passes.
          s.plaid.verifiedAt.sandbox = null;
        }
      });
    } catch (err) {
      if (err?.code === 'LINK_IN_PROGRESS') {
        return {
          statusCode: 409,
          body: { ok: false, code: 'LINK_IN_PROGRESS', error: err.message },
        };
      }
      return {
        statusCode: 500,
        body: { ok: false, outcome: 'RELOAD_FAILED', error: 'Could not apply the new keys. Previous settings were restored.' },
      };
    }

    const baseChecks = [
      { id: 'keys', ok: true },
      { id: 'transactions', ok: verification.products.transactions === 'ok' },
      { id: 'liabilities', ok: verification.products.liabilities === 'ok' },
    ];

    if (expect === 'sandbox') {
      const sbClient = createTempPlaidClient({
        clientId: effectiveClientId,
        secret: secretCheck.value,
        env: 'sandbox',
      });
      const selfTest = await executeSelfTest(sbClient);
      if (selfTest.ok) {
        markSandboxVerified(new Date(now()).toISOString());
      }
      const allChecks = [...baseChecks, ...selfTest.checks];
      if (!selfTest.ok) {
        return {
          statusCode: 422,
          body: {
            ok: false,
            outcome: 'SELF_TEST_FAILED',
            environment: 'sandbox',
            saved: true,
            checks: allChecks,
            help: selfTest.help,
            ...(cleared.length ? { cleared } : {}),
            status: getStatus(),
          },
        };
      }
      return {
        statusCode: 200,
        body: {
          ok: true,
          outcome: verification.outcome,
          environment: 'sandbox',
          checks: allChecks,
          ...(verification.help ? { help: verification.help } : {}),
          ...(cleared.length ? { cleared } : {}),
          status: getStatus(),
        },
      };
    }

    return {
      statusCode: 200,
      body: {
        ok: true,
        outcome: verification.outcome,
        environment: 'production',
        checks: baseChecks,
        ...(verification.help ? { help: verification.help } : {}),
        ...(cleared.length ? { cleared } : {}),
        status: getStatus(),
      },
    };
  }

  async function setPlan({ plan }) {
    const envRefusal = refuseIfEnvManaged();
    if (envRefusal) return envRefusal;

    if (!VALID_PLANS.has(plan)) {
      return {
        statusCode: 400,
        body: { ok: false, error: 'plan must be "trial" or "paid".' },
      };
    }

    try {
      await mutateAndReload((s) => {
        s.plaid.plan = plan;
      });
    } catch (err) {
      if (err?.code === 'LINK_IN_PROGRESS') {
        return { statusCode: 409, body: { ok: false, code: 'LINK_IN_PROGRESS', error: err.message } };
      }
      return { statusCode: 500, body: { ok: false, error: 'Could not save plan. Previous settings were restored.' } };
    }
    return { statusCode: 200, body: { ok: true, status: getStatus() } };
  }

  async function goLive({ plan, backup, understoodLifetimeLimit }) {
    const envRefusal = refuseIfEnvManaged();
    if (envRefusal) return envRefusal;

    const snap = getSnapshot();
    if (!snap.keys.production.saved || !snap.keys.production.verifiedAt) {
      return {
        statusCode: 409,
        body: {
          ok: false,
          code: 'PRODUCTION_SECRET_REQUIRED',
          error: 'Save and verify your Production secret before turning on real banks.',
        },
      };
    }

    if (!VALID_PLANS.has(plan)) {
      return {
        statusCode: 400,
        body: { ok: false, error: 'plan must be "trial" or "paid".' },
      };
    }
    if (!VALID_BACKUPS.has(backup)) {
      return {
        statusCode: 400,
        body: { ok: false, error: 'backup must be "made" or "skipped".' },
      };
    }
    if (plan === 'trial' && understoodLifetimeLimit !== true) {
      return {
        statusCode: 400,
        body: {
          ok: false,
          code: 'LIFETIME_LIMIT_ACK_REQUIRED',
          error: 'Please confirm that you understand the 10 lifetime connections limit on the Trial plan.',
        },
      };
    }

    const liveIso = new Date(now()).toISOString();
    try {
      await mutateAndReload((s) => {
        s.plaid.plan = plan;
        s.plaid.liveSince = s.plaid.liveSince || liveIso;
        s.mode = 'real';
      });
    } catch (err) {
      if (err?.code === 'LINK_IN_PROGRESS') {
        return { statusCode: 409, body: { ok: false, code: 'LINK_IN_PROGRESS', error: err.message } };
      }
      return { statusCode: 500, body: { ok: false, error: 'Could not turn on real banks. Previous settings were restored.' } };
    }
    return { statusCode: 200, body: { ok: true, status: getStatus() } };
  }

  async function setMode({ mode }) {
    const envRefusal = refuseIfEnvManaged();
    if (envRefusal) return envRefusal;

    if (!VALID_MODES.has(mode)) {
      return {
        statusCode: 400,
        body: { ok: false, error: 'mode must be "real" or "sandbox".' },
      };
    }

    const snap = getSnapshot();
    if (mode === 'sandbox' && snap.databasePathForced) {
      return {
        statusCode: 409,
        body: {
          ok: false,
          code: 'DATABASE_PATH_FIXED',
          error: 'Practice mode is unavailable while DATABASE_PATH pins a single database file.',
        },
      };
    }

    try {
      await mutateAndReload((s) => {
        s.mode = mode;
      });
    } catch (err) {
      if (err?.code === 'LINK_IN_PROGRESS') {
        return { statusCode: 409, body: { ok: false, code: 'LINK_IN_PROGRESS', error: err.message } };
      }
      return { statusCode: 500, body: { ok: false, error: 'Could not switch mode. Previous settings were restored.' } };
    }
    return { statusCode: 200, body: { ok: true, status: getStatus() } };
  }

  async function removeKeys({ which, confirm }) {
    const envRefusal = refuseIfEnvManaged();
    if (envRefusal) return envRefusal;

    if (!VALID_REMOVE.has(which)) {
      return {
        statusCode: 400,
        body: { ok: false, error: 'which must be "sandbox", "production", or "all".' },
      };
    }
    if (confirm !== true && confirm !== 'REMOVE') {
      return {
        statusCode: 400,
        body: { ok: false, error: 'Confirmation is required to remove saved keys.' },
      };
    }

    try {
      await mutateAndReload((s) => {
        if (which === 'sandbox' || which === 'all') {
          s.plaid.secrets.sandbox = null;
          s.plaid.verifiedAt.sandbox = null;
          s.plaid.products.sandbox = { transactions: 'unknown', liabilities: 'unknown' };
        }
        if (which === 'production' || which === 'all') {
          s.plaid.secrets.production = null;
          s.plaid.verifiedAt.production = null;
          s.plaid.products.production = { transactions: 'unknown', liabilities: 'unknown' };
          s.plaid.liveSince = null;
        }
        if (which === 'all') {
          s.plaid.clientId = null;
        }
      });
    } catch (err) {
      if (err?.code === 'LINK_IN_PROGRESS') {
        return { statusCode: 409, body: { ok: false, code: 'LINK_IN_PROGRESS', error: err.message } };
      }
      return { statusCode: 500, body: { ok: false, error: 'Could not remove keys. Previous settings were restored.' } };
    }
    return { statusCode: 200, body: { ok: true, status: getStatus() } };
  }

  async function setAdvanced(body) {
    const hasLinkMode = Object.prototype.hasOwnProperty.call(body, 'linkMode');
    const hasRedirectUri = Object.prototype.hasOwnProperty.call(body, 'redirectUri');
    if (!hasLinkMode && !hasRedirectUri) {
      return {
        statusCode: 400,
        body: { ok: false, error: 'Provide linkMode or redirectUri.' },
      };
    }

    const snap = getSnapshot();
    let nextLinkMode;
    let nextRedirectUri;

    if (hasLinkMode) {
      if (snap.advanced.linkModeManagedBy === 'environment') {
        return {
          statusCode: 409,
          body: {
            ok: false,
            code: 'MANAGED_BY_ENVIRONMENT',
            error: 'PLAID_LINK_MODE is managed by the environment.',
          },
        };
      }
      if (body.linkMode === null || body.linkMode === '') {
        nextLinkMode = 'auto';
      } else if (typeof body.linkMode === 'string' && VALID_LINK_MODES.has(body.linkMode)) {
        nextLinkMode = body.linkMode;
      } else {
        return {
          statusCode: 400,
          body: { ok: false, error: 'linkMode must be "auto", "hosted", "embedded", or null.' },
        };
      }
    }

    if (hasRedirectUri) {
      if (snap.advanced.redirectUriManagedBy === 'environment') {
        return {
          statusCode: 409,
          body: {
            ok: false,
            code: 'MANAGED_BY_ENVIRONMENT',
            error: 'PLAID_REDIRECT_URI is managed by the environment.',
          },
        };
      }
      const checked = validateRedirectUri(body.redirectUri);
      if (!checked.ok) {
        return { statusCode: 400, body: { ok: false, error: checked.error } };
      }
      nextRedirectUri = checked.value;
    }

    try {
      await mutateAndReload((s) => {
        if (hasLinkMode) s.plaid.linkMode = nextLinkMode;
        if (hasRedirectUri) s.plaid.redirectUri = nextRedirectUri;
      });
    } catch (err) {
      if (err?.code === 'LINK_IN_PROGRESS') {
        return { statusCode: 409, body: { ok: false, code: 'LINK_IN_PROGRESS', error: err.message } };
      }
      return { statusCode: 500, body: { ok: false, error: 'Could not save advanced settings. Previous settings were restored.' } };
    }
    return { statusCode: 200, body: { ok: true, status: getStatus() } };
  }

  function createBackup() {
    return createManualBackup();
  }

  function explainError(code) {
    const raw = typeof code === 'string' ? code.trim() : '';
    return {
      code: raw.toUpperCase(),
      ...explainPlaidError(raw),
    };
  }

  return {
    getStatus,
    needsStepUpForKeys,
    saveKeys,
    runSelfTest,
    setPlan,
    goLive,
    setMode,
    removeKeys,
    setAdvanced,
    createBackup,
    explainError,
  };
}

function sendResult(res, result) {
  res.setHeader('Cache-Control', 'no-store');
  if (result.headers) {
    for (const [k, v] of Object.entries(result.headers)) res.setHeader(k, v);
  }
  return res.status(result.statusCode).json(result.body);
}

/**
 * Registers the Plaid setup route group on `app` using `app.get` / `app.post`
 * only (architecture D12). Every response carries `Cache-Control: no-store`.
 */
export function createPlaidSetupRoutes({ plaidSetup, webLogin }) {
  const stepUp = requireRecentSignIn(webLogin);

  return (app) => {
    app.get('/api/setup/plaid', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(plaidSetup.getStatus());
    });

    app.get('/api/plaid/help/:code', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(plaidSetup.explainError(req.params.code));
    });

    app.post('/api/backups', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const result = plaidSetup.createBackup();
      if (!result.ok) return res.status(result.statusCode || 400).json(result.body);
      res.json(result.body);
    });

    app.post('/api/setup/plaid/advanced', async (req, res, next) => {
      try {
        const result = await plaidSetup.setAdvanced(req.body ?? {});
        sendResult(res, result);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/setup/plaid/plan', async (req, res, next) => {
      try {
        const result = await plaidSetup.setPlan(req.body ?? {});
        sendResult(res, result);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/setup/plaid/keys', async (req, res, next) => {
      try {
        const body = req.body ?? {};
        // D9: overwriting a saved secret or changing client_id needs a recent remote sign-in.
        if (plaidSetup.needsStepUpForKeys({ clientId: body.clientId, expect: body.expect })) {
          if (webLogin && !webLogin.checkRecentSignIn(req)) {
            res.setHeader('Cache-Control', 'no-store');
            return res.status(403).json({
              code: 'REAUTH_REQUIRED',
              error: 'Please enter your password again to continue.',
            });
          }
        }
        const result = await plaidSetup.saveKeys({
          clientId: body.clientId,
          secret: body.secret,
          expect: body.expect,
          confirm: body.confirm,
        });
        sendResult(res, result);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/setup/plaid/self-test', async (req, res, next) => {
      try {
        const result = await plaidSetup.runSelfTest();
        sendResult(res, result);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/setup/plaid/go-live', async (req, res, next) => {
      try {
        const result = await plaidSetup.goLive(req.body ?? {});
        sendResult(res, result);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/setup/plaid/mode', async (req, res, next) => {
      try {
        const result = await plaidSetup.setMode(req.body ?? {});
        sendResult(res, result);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/setup/plaid/remove', stepUp, async (req, res, next) => {
      try {
        const result = await plaidSetup.removeKeys(req.body ?? {});
        sendResult(res, result);
      } catch (err) {
        next(err);
      }
    });
  };
}
