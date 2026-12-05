/**
 * Claude Code usage provider (read-only).
 *
 * Claude Code is an App subscription: weekly usage plus a rolling five-hour
 * window. There is no documented local usage API, so this provider only reads a
 * JSON export the operator saves from the app's own usage screen.
 *
 * The two windows are always separate observations — they are never merged into
 * a single percentage.
 */
const { createLocalFileProvider, assertQuotaEntries } = require('./base');

const QUOTA_TYPES = ['weekly', 'five_hour', 'unknown'];
const DEFAULT_FILE = 'data/usage-imports/claude_code.json';
const CATALOG = {
    models: [
        { modelId: 'account', label: 'Claude Code 帳號總量', quotaType: 'weekly', windowHours: 168 },
        { modelId: 'account', label: 'Claude Code 5 小時視窗', quotaType: 'five_hour', windowHours: 5 }
    ]
};

function parse(data) {
    const entries = data.quotas || data.windows || data.usage;
    assertQuotaEntries(entries, QUOTA_TYPES, 'claude_code');
    return {
        observations: entries.map((entry) => ({
            accountLabel: data.accountLabel || data.plan || null,
            modelId: entry.modelId || 'account',
            quotaType: entry.quotaType,
            usageValue: entry.used ?? entry.usageValue ?? null,
            limitValue: entry.limit ?? entry.limitValue ?? null,
            usageUnit: entry.unit || entry.usageUnit || 'percent',
            usagePercent: entry.percent ?? entry.usagePercent ?? null,
            remainingValue: entry.remaining ?? entry.remainingValue ?? null,
            remainingUnit: entry.remainingUnit || entry.unit || entry.usageUnit || null,
            resetAt: entry.resetAt || entry.resetsAt || null,
            resetType: entry.resetType || (entry.quotaType === 'weekly' ? 'weekly' : 'rolling'),
            observedAt: entry.observedAt || data.observedAt || null,
            status: entry.status || 'ok',
            confidence: entry.confidence || data.confidence || 'medium',
            sourceType: data.sourceType || 'manual_import',
            detail: {
                plan: data.plan || null,
                sourceNote: data.sourceNote || null
            }
        }))
    };
}

const claudeCodeProvider = createLocalFileProvider({
    id: 'claude_code',
    label: 'Claude Code',
    description: 'Claude Code 週用量與 5 小時視窗（需自 App 用量畫面匯出的本機 JSON）',
    defaultRelativePath: DEFAULT_FILE,
    sourceType: 'manual_import',
    confidence: 'medium',
    quotaTypes: QUOTA_TYPES,
    catalog: CATALOG,
    parse
});

module.exports = { claudeCodeProvider, CATALOG, DEFAULT_FILE, QUOTA_TYPES };
