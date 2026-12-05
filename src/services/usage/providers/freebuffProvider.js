/**
 * Freebuff usage provider (read-only).
 *
 * Freebuff resets daily and tracks each model separately. Two known model
 * windows are documented (GPT Luna ≈ 5 hours, DeepSeek Slow ≈ 21 hours), but
 * they are *ranges from product knowledge*, not confirmed live quota numbers:
 * the provider therefore publishes the catalogue with `catalogVerified:false`
 * and only ever shows model rows that came from the actual export.
 *
 * Each model is a separate observation. A model quota is never added to another
 * model's quota, and "remaining time" is kept in `detail.cooldownHours` rather
 * than being converted into a percentage.
 */
const { createLocalFileProvider, assertQuotaEntries } = require('./base');

const QUOTA_TYPES = ['daily', 'five_hour', 'session', 'unknown'];
const DEFAULT_FILE = 'data/usage-imports/freebuff.json';
const CATALOG = {
    models: [
        { modelId: 'gpt-luna', label: 'GPT Luna', quotaType: 'daily', windowHours: 5, verified: false },
        { modelId: 'deepseek-slow', label: 'DeepSeek Slow', quotaType: 'daily', windowHours: 21, verified: false }
    ],
    note: '模型清單與小時數為已知產品規則，尚未由實際 App 畫面確認。'
};

function parse(data) {
    const entries = data.models || data.quotas || data.usage;
    assertQuotaEntries(entries, QUOTA_TYPES, 'freebuff');
    return {
        observations: entries.map((entry) => ({
            accountLabel: data.accountLabel || data.plan || null,
            modelId: entry.modelId || entry.model || 'account',
            quotaType: entry.quotaType || 'daily',
            usageValue: entry.used ?? entry.usageValue ?? null,
            limitValue: entry.limit ?? entry.limitValue ?? null,
            usageUnit: entry.unit || entry.usageUnit || 'percent',
            usagePercent: entry.percent ?? entry.usagePercent ?? null,
            remainingValue: entry.remaining ?? entry.remainingValue ?? null,
            remainingUnit: entry.remainingUnit || entry.unit || entry.usageUnit || null,
            resetAt: entry.resetAt || entry.resetsAt || null,
            resetType: entry.resetType || 'daily',
            observedAt: entry.observedAt || data.observedAt || null,
            status: entry.status || 'ok',
            confidence: entry.confidence || data.confidence || 'medium',
            sourceType: data.sourceType || 'manual_import',
            detail: {
                cooldownHours: typeof entry.cooldownHours === 'number' ? entry.cooldownHours : null,
                remainingTimeLabel: typeof entry.remainingTimeLabel === 'string' ? entry.remainingTimeLabel : null,
                plan: data.plan || null,
                sourceNote: data.sourceNote || null
            }
        }))
    };
}

const freebuffProvider = createLocalFileProvider({
    id: 'freebuff',
    label: 'Freebuff',
    description: 'Freebuff 每日額度與各模型額度（需自 App 用量畫面匯出的本機 JSON）',
    defaultRelativePath: DEFAULT_FILE,
    sourceType: 'manual_import',
    confidence: 'medium',
    quotaTypes: QUOTA_TYPES,
    catalog: CATALOG,
    parse
});

module.exports = { freebuffProvider, CATALOG, DEFAULT_FILE, QUOTA_TYPES };
