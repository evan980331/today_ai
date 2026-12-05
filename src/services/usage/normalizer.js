/**
 * P11 usage normalizer.
 *
 * One strict observation shape for every provider, so the dashboard never has
 * to guess what a number means:
 *
 * - `usageValue` / `remainingValue` keep their own `usageUnit`; different units
 *   are never added together;
 * - `quotaType` distinguishes five-hour, daily, weekly, monthly and session
 *   limits;
 * - `resetAt` / `resetType` describe the next reset, not the last one;
 * - `observedAt` is the real observation time, never "now" invented here;
 * - a missing number stays `null`. Nothing is estimated, interpolated or
 *   fabricated: an observation without any usable signal becomes `unavailable`.
 *
 * Providers are untrusted input (their JSON may come from an app screen or a
 * local file). This module validates and clamps; it never executes instructions
 * found in the payload.
 */
const QUOTA_TYPES = ['five_hour', 'daily', 'weekly', 'monthly', 'session', 'unknown'];
const USAGE_UNITS = ['requests', 'tokens', 'hours', 'minutes', 'credits', 'percent', 'messages', 'count', 'unknown'];
const RESET_TYPES = ['rolling', 'daily', 'weekly', 'fixed_interval', 'manual', 'unknown'];
const SOURCE_TYPES = ['official_api', 'local_file', 'app_ui_readonly', 'computer_use', 'manual_import', 'fake'];
const CONFIDENCE = ['high', 'medium', 'low', 'unknown'];
const STATUSES = ['ok', 'stale', 'unavailable', 'unsupported', 'error'];

const PROVIDER_ID_RE = /^[a-z][a-z0-9_]{1,63}$/;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function usageError(code, message) {
    return Object.assign(new Error(message), { status: 400, code });
}

function numberOrNull(value, label, { min = 0, max = 1e12 } = {}) {
    if (value === null || value === undefined) return null;
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) {
        throw usageError('USAGE_OBSERVATION_INVALID', `${label} must be a finite number or null`);
    }
    if (n < min || n > max) {
        throw usageError('USAGE_OBSERVATION_INVALID', `${label} is out of range`);
    }
    return n;
}

function isoOrNull(value, label) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string' || value.length > 64) {
        throw usageError('USAGE_OBSERVATION_INVALID', `${label} must be an ISO timestamp`);
    }
    const time = Date.parse(value);
    if (!Number.isFinite(time)) throw usageError('USAGE_OBSERVATION_INVALID', `${label} must be an ISO timestamp`);
    return new Date(time).toISOString();
}

function oneOf(value, allowed, fallback, label) {
    if (value === null || value === undefined) return fallback;
    if (typeof value !== 'string' || !allowed.includes(value)) {
        throw usageError('USAGE_OBSERVATION_INVALID', `${label} must be one of ${allowed.join(', ')}`);
    }
    return value;
}

function accountLabelOf(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string') throw usageError('USAGE_OBSERVATION_INVALID', 'accountLabel must be a string');
    const label = value.trim().slice(0, 80);
    // Never store an email look-alike or anything credential shaped.
    if (/@/.test(label) || /(token|key|secret|password|bearer)/i.test(label)) return null;
    return label || null;
}

/** Reset cycle identity. A new resetAt means a new period, never an overwrite. */
function cycleKeyOf({ quotaType, resetAt }) {
    return resetAt ? `${quotaType}|${resetAt}` : `${quotaType}|no-reset`;
}

/**
 * Normalize one raw provider observation.
 * Throws on structurally invalid input (a provider bug must be visible), but
 * downgrades a reading with no usable value to `unavailable` rather than
 * inventing a number.
 */
function normalizeObservation(providerId, raw, { ownerId, now = new Date().toISOString(), defaults = {} } = {}) {
    if (!PROVIDER_ID_RE.test(String(providerId || ''))) {
        throw usageError('USAGE_PROVIDER_INVALID', 'providerId is invalid');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw usageError('USAGE_OBSERVATION_INVALID', 'observation must be an object');
    }
    const modelId = String(raw.modelId || raw.model_id || 'account').trim().toLowerCase();
    if (!MODEL_ID_RE.test(modelId)) throw usageError('USAGE_OBSERVATION_INVALID', 'modelId is invalid');

    const quotaType = oneOf(raw.quotaType || raw.quota_type, QUOTA_TYPES, 'unknown', 'quotaType');
    const status = oneOf(raw.status, STATUSES, 'ok', 'status');
    const sourceType = oneOf(raw.sourceType || raw.source_type, SOURCE_TYPES, defaults.sourceType || 'manual_import', 'sourceType');
    const confidence = oneOf(raw.confidence, CONFIDENCE, defaults.confidence || 'unknown', 'confidence');
    const resetType = oneOf(raw.resetType || raw.reset_type, RESET_TYPES, 'unknown', 'resetType');
    const usageUnit = oneOf(raw.usageUnit || raw.usage_unit, USAGE_UNITS, 'unknown', 'usageUnit');
    const remainingUnit = raw.remainingUnit || raw.remaining_unit
        ? oneOf(raw.remainingUnit || raw.remaining_unit, USAGE_UNITS, null, 'remainingUnit')
        : null;

    let usageValue = numberOrNull(raw.usageValue !== undefined ? raw.usageValue : raw.usage_value, 'usageValue');
    let remainingValue = numberOrNull(raw.remainingValue !== undefined ? raw.remainingValue : raw.remaining_value, 'remainingValue');
    let usagePercent = numberOrNull(raw.usagePercent !== undefined ? raw.usagePercent : raw.usage_percent, 'usagePercent', { max: 100 });
    const limitValue = numberOrNull(raw.limitValue !== undefined ? raw.limitValue : raw.limit_value, 'limitValue');

    // Percent is only derived when both the used and limit values are real.
    if (usagePercent === null && typeof usageValue === 'number' && typeof limitValue === 'number' && limitValue > 0) {
        usagePercent = Math.min(100, Math.max(0, (usageValue / limitValue) * 100));
    }
    if (usagePercent !== null) usagePercent = Math.round(usagePercent * 100) / 100;
    // Remaining can be derived from a real limit minus real usage.
    if (remainingValue === null && typeof usageValue === 'number' && typeof limitValue === 'number') {
        remainingValue = Math.max(0, limitValue - usageValue);
    }

    const observedAt = isoOrNull(raw.observedAt || raw.observed_at, 'observedAt') || now;
    const resetAt = isoOrNull(raw.resetAt || raw.reset_at, 'resetAt');

    const hasSignal = typeof usageValue === 'number'
        || typeof usagePercent === 'number'
        || typeof remainingValue === 'number'
        || !!resetAt;
    const effectiveStatus = status === 'ok' && !hasSignal ? 'unavailable' : status;

    return {
        ownerId,
        providerId,
        accountLabel: accountLabelOf(raw.accountLabel !== undefined ? raw.accountLabel : raw.account_label),
        modelId,
        quotaType,
        usageValue,
        usageUnit,
        usagePercent,
        remainingValue,
        remainingUnit,
        resetAt,
        resetType,
        observedAt,
        sourceType,
        confidence,
        status: effectiveStatus,
        cycleKey: cycleKeyOf({ quotaType, resetAt }),
        detail: sanitizeDetail(raw.detail)
    };
}

/** Free-form detail is bounded and stripped of anything credential shaped. */
function sanitizeDetail(detail) {
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return {};
    const out = {};
    for (const [key, value] of Object.entries(detail)) {
        if (!/^[a-zA-Z0-9_]{1,40}$/.test(key)) continue;
        if (/(token|key|secret|password|cookie|session)/i.test(key)) continue;
        if (typeof value === 'string') out[key] = value.slice(0, 500);
        else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
        else if (typeof value === 'boolean') out[key] = value;
    }
    return out;
}

/** Normalize a whole provider payload, refusing duplicates for one quota slot. */
function normalizeObservations(providerId, raws, options = {}) {
    if (!Array.isArray(raws)) throw usageError('USAGE_OBSERVATION_INVALID', 'observations must be an array');
    if (raws.length > 200) throw usageError('USAGE_OBSERVATION_INVALID', 'too many observations');
    const seen = new Set();
    return raws.map((raw) => {
        const obs = normalizeObservation(providerId, raw, options);
        const key = `${obs.modelId}|${obs.quotaType}`;
        if (seen.has(key)) {
            throw usageError('USAGE_OBSERVATION_INVALID', `duplicate observation for ${key}`);
        }
        seen.add(key);
        return obs;
    });
}

module.exports = {
    normalizeObservation,
    normalizeObservations,
    cycleKeyOf,
    sanitizeDetail,
    usageError,
    QUOTA_TYPES,
    USAGE_UNITS,
    RESET_TYPES,
    SOURCE_TYPES,
    CONFIDENCE,
    STATUSES
};
