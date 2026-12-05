/**
 * P11 reset schedule helper.
 *
 * A quota window is described by its type, its reset type and (when the app
 * exposes one) an explicit reset timestamp. When no timestamp is available we
 * only derive a *window end* from the observation time for fixed-length windows
 * — this is a schedule, never a usage estimate.
 */
const WINDOW_MS = {
    five_hour: 5 * 60 * 60 * 1000,
    daily: 24 * 60 * 60 * 1000,
    weekly: 7 * 24 * 60 * 60 * 1000,
    monthly: 30 * 24 * 60 * 60 * 1000,
    session: null,
    unknown: null
};

const QUOTA_LABEL = {
    five_hour: '5 小時',
    daily: '每日',
    weekly: '每週',
    monthly: '每月',
    session: '工作階段',
    unknown: '未知週期'
};

function computeResetAt({ quotaType, resetAt = null, observedAt = null } = {}) {
    if (resetAt) {
        const time = Date.parse(resetAt);
        if (Number.isFinite(time)) return new Date(time).toISOString();
    }
    const window = WINDOW_MS[quotaType];
    if (!window || !observedAt) return null;
    const base = Date.parse(observedAt);
    if (!Number.isFinite(base)) return null;
    return new Date(base + window).toISOString();
}

/** Milliseconds until the next reset, or null when the schedule is unknown. */
function remainingMs({ resetAt = null, quotaType = 'unknown', observedAt = null, now = null } = {}) {
    const target = resetAt || computeResetAt({ quotaType, observedAt });
    if (!target) return null;
    const nowMs = now ? Date.parse(now) : Date.now();
    const targetMs = Date.parse(target);
    if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) return null;
    return Math.max(0, targetMs - nowMs);
}

function describeQuota(quotaType) {
    return QUOTA_LABEL[quotaType] || quotaType;
}

module.exports = { computeResetAt, remainingMs, describeQuota, WINDOW_MS, QUOTA_LABEL };
