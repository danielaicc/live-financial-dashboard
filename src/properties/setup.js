/**
 * RentCast BYOK setup service and optional Express route group.
 *
 * Security boundary (D6, D9, D12):
 * - Never imports anything from `src/settings/`; runtime passes narrow callbacks.
 * - API key is write-only and never returned, logged, or included in error messages.
 * - Remote key save/remove require recent sign-in (D9 step-up: 403 REAUTH_REQUIRED).
 * - Monthly call cap is checked and incremented BEFORE calling the provider so
 *   concurrent refreshes cannot exceed the free tier.
 */
import { addPropertyValuation, getProperty, updateProperty } from '../services/properties.js';
import { RentCastError } from './rentcast.js';

const MAX_KEY_LENGTH = 200;
const MAX_MONTHLY_CAP = 49;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function cleanApiKey(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Enter your RentCast API key.' };
  let v = raw.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  if (!v) return { ok: false, error: 'RentCast API key cannot be empty.' };
  if (v.length > MAX_KEY_LENGTH) {
    return { ok: false, error: `RentCast API key is too long (maximum ${MAX_KEY_LENGTH} characters).` };
  }
  if (CONTROL_CHAR_RE.test(v)) {
    return { ok: false, error: 'RentCast API key contains invalid characters.' };
  }
  return { ok: true, value: v };
}

function monthKeyFor(nowMs) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function createRentCastService({
  provider,
  getPublicView,
  readRentCastSecret,
  saveApiKey,
  saveSettings,
  removeApiKey,
  reserveMonthlyCall,
  isRemoteRequest,
  isRecentSignIn,
  now = () => Date.now(),
} = {}) {
  function ensureStepUp(req) {
    if (isRemoteRequest?.(req) && !isRecentSignIn?.(req)) {
      return {
        ok: false,
        status: 403,
        body: { code: 'REAUTH_REQUIRED', error: 'Please enter your password again to continue.' },
      };
    }
    return { ok: true };
  }

  function statusView() {
    return getPublicView(monthKeyFor(now()));
  }

  async function saveKey({ apiKey } = {}, req) {
    const stepUp = ensureStepUp(req);
    if (!stepUp.ok) return stepUp;
    const cleaned = cleanApiKey(apiKey);
    if (!cleaned.ok) {
      return { ok: false, status: 400, body: { error: cleaned.error } };
    }
    const verifiedAt = new Date(now()).toISOString();
    saveApiKey({ apiKey: cleaned.value, verifiedAt });
    return { ok: true, status: 200, body: { ok: true, rentcast: statusView() } };
  }

  function updateSettings({ monthlyCap, autoRefresh } = {}) {
    const patch = {};
    if (monthlyCap !== undefined) {
      const cap = Number(monthlyCap);
      if (!Number.isInteger(cap) || cap < 1 || cap > MAX_MONTHLY_CAP) {
        return {
          ok: false,
          status: 400,
          body: { error: `Monthly call cap must be a whole number between 1 and ${MAX_MONTHLY_CAP}.` },
        };
      }
      patch.monthlyCap = cap;
    }
    if (autoRefresh !== undefined) {
      patch.autoRefresh = Boolean(autoRefresh);
    }
    saveSettings(patch);
    return { ok: true, status: 200, body: { ok: true, rentcast: statusView() } };
  }

  function removeKey({ confirm } = {}, req) {
    const stepUp = ensureStepUp(req);
    if (!stepUp.ok) return stepUp;
    if (confirm !== true) {
      return { ok: false, status: 400, body: { error: 'Confirm removal before deleting your RentCast key.' } };
    }
    removeApiKey();
    return { ok: true, status: 200, body: { ok: true, rentcast: statusView() } };
  }

  async function refreshProperty(db, environment, accountId, { today, syncPropertyType = false } = {}) {
    const prop = getProperty(db, environment, accountId, { today });
    if (!prop) {
      return { ok: false, status: 404, body: { error: 'Property not found.' } };
    }
    const apiKey = readRentCastSecret();
    if (!apiKey) {
      return {
        ok: false,
        status: 409,
        body: {
          code: 'RENTCAST_NOT_CONFIGURED',
          error: 'Add your free RentCast API key in Settings (or enter estimates manually).',
        },
      };
    }

    const mk = monthKeyFor(now());
    const reservation = reserveMonthlyCall(mk);
    if (!reservation.allowed) {
      return {
        ok: false,
        status: 429,
        body: {
          code: 'MONTHLY_QUOTA_REACHED',
          error: `Monthly RentCast call cap reached (${reservation.used}/${reservation.cap}). Try again next month or raise the cap (max ${MAX_MONTHLY_CAP}).`,
          rentcast: statusView(),
        },
      };
    }

    try {
      const avm = await provider.lookupValuation({
        apiKey,
        address: prop.formatted_address,
        propertyType: syncPropertyType ? undefined : prop.property_type,
        bedrooms: prop.beds ?? undefined,
        bathrooms: prop.baths ?? undefined,
        squareFootage: prop.sqft ?? undefined,
      });

      const attrPatch = {};
      if (syncPropertyType && avm.attributes?.property_type) {
        attrPatch.property_type = avm.attributes.property_type;
      }
      if (prop.beds == null && avm.attributes?.beds != null) attrPatch.beds = avm.attributes.beds;
      if (prop.baths == null && avm.attributes?.baths != null) attrPatch.baths = avm.attributes.baths;
      if (prop.sqft == null && avm.attributes?.sqft != null) attrPatch.sqft = avm.attributes.sqft;
      if (prop.year_built == null && avm.attributes?.year_built != null) attrPatch.year_built = avm.attributes.year_built;
      if (Object.keys(attrPatch).length) {
        updateProperty(db, accountId, attrPatch, { environment, today });
      }

      const saved = addPropertyValuation(
        db,
        accountId,
        {
          source: 'rentcast',
          value_cents: avm.value_cents,
          low_cents: avm.low_cents,
          high_cents: avm.high_cents,
          as_of_date: today,
          comps: avm.comps,
          notes: 'Fetched from RentCast AVM',
        },
        { environment, today }
      );

      return {
        ok: true,
        status: 200,
        body: {
          valuation_id: saved.valuation_id,
          property: saved.property,
          rentcast: statusView(),
        },
      };
    } catch (err) {
      if (err instanceof RentCastError) {
        return {
          ok: false,
          status: err.status,
          body: { code: err.code, error: err.message, rentcast: statusView() },
        };
      }
      return {
        ok: false,
        status: 502,
        body: { code: 'RENTCAST_ERROR', error: 'Could not refresh property valuation.', rentcast: statusView() },
      };
    }
  }

  return {
    statusView,
    saveKey,
    updateSettings,
    removeKey,
    refreshProperty,
  };
}

export function createRentCastSetupRoutes({ rentcastService }) {
  return (app) => {
    app.get('/api/setup/rentcast', (req, res) => {
      res.json({ rentcast: rentcastService.statusView() });
    });

    app.post('/api/setup/rentcast/key', async (req, res) => {
      const r = await rentcastService.saveKey(req.body ?? {}, req);
      res.status(r.status).json(r.body);
    });

    app.post('/api/setup/rentcast/settings', (req, res) => {
      const r = rentcastService.updateSettings(req.body ?? {});
      res.status(r.status).json(r.body);
    });

    app.post('/api/setup/rentcast/remove', (req, res) => {
      const r = rentcastService.removeKey(req.body ?? {}, req);
      res.status(r.status).json(r.body);
    });
  };
}
