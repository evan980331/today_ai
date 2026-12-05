/**
 * Antigravity usage provider (read-only).
 *
 * Antigravity reports a weekly allowance plus per-model categories. This
 * provider keeps every model/category as its own observation and never folds
 * them into one account percentage.
 *
 * Like the other App providers it reads a local JSON export; there is no
 * documented usage API and no credential is touched.
 */
const { createLocalFileProvider, assertQuotaEntries } = require('./base');

const QUOTA_TYPES = ['weekly', 'daily', 'five_hour', 'unknown'];
const DEFAULT_FILE = 'data/usage-imports/antigravity.json';
const CATALOG = {
    models: [
        { modelId: 'account', label: 'Antigravity 週額度', quotaType: 'weekly', windowHours: 168 }
    ],
    note: '模型分類以 App 顯示為準；未取得實際分類前僅保留 account 週額度。'
};

function parse(data) {
    const entries = data.quotas || data.models || data.usage;
    assertQuotaEntries(entries, QUOTA_TYPES, 'antigravity');
    return {
        observations: entries.map((entry) => ({
            accountLabel: data.accountLabel || data.plan || null,
            modelId: entry.modelId || entry.model || 'account',
            quotaType: entry.quotaType || 'weekly',
            usageValue: entry.used ?? entry.usageValue ?? null,
            limitValue: entry.limit ?? entry.limitValue ?? null,
            usageUnit: entry.unit || entry.usageUnit || 'percent',
            usagePercent: entry.percent ?? entry.usagePercent ?? null,
            remainingValue: entry.remaining ?? entry.remainingValue ?? null,
            remainingUnit: entry.remainingUnit || entry.unit || entry.usageUnit || null,
            resetAt: entry.resetAt || entry.resetsAt || null,
            resetType: entry.resetType || 'weekly',
            observedAt: entry.observedAt || data.observedAt || null,
            status: entry.status || 'ok',
            confidence: entry.confidence || data.confidence || 'medium',
            sourceType: data.sourceType || 'manual_import',
            detail: {
                category: entry.category || null,
                plan: data.plan || null,
                sourceNote: data.sourceNote || null
            }
        }))
    };
}

const antigravityProvider = createLocalFileProvider({
    id: 'antigravity',
    label: 'Antigravity',
    description: 'Antigravity 週額度與模型分類（需自 App 用量畫面匯出的本機 JSON）',
    defaultRelativePath: DEFAULT_FILE,
    sourceType: 'manual_import',
    confidence: 'medium',
    quotaTypes: QUOTA_TYPES,
    catalog: CATALOG,
    parse
});

module.exports = { antigravityProvider, CATALOG, DEFAULT_FILE, QUOTA_TYPES };
