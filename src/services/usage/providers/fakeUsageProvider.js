/**
 * Deterministic fake usage provider.
 *
 * Used by tests and by an explicit `demo` configuration only. Its rows are
 * always `sourceType: 'fake'`, so the dashboard and API can label them and they
 * can never be mistaken for real App usage.
 */
function createFakeUsageProvider({
    id = 'fake', label = 'Fake Provider', failure = null, observations = null
} = {}) {
    const defaults = [
        {
            modelId: 'fake-model', quotaType: 'daily', usageValue: 12, limitValue: 100,
            usageUnit: 'requests', resetAt: null, resetType: 'daily', confidence: 'high', detail: { injected: true }
        },
        {
            modelId: 'fake-model', quotaType: 'five_hour', usageValue: 40, limitValue: 100,
            usageUnit: 'requests', usagePercent: 40, resetType: 'rolling', confidence: 'high'
        }
    ];
    return {
        id,
        label,
        readOnly: true,
        fake: true,
        description: 'Fake provider for tests and demos (never real usage)',
        sourceType: 'fake',
        quotaTypes: ['five_hour', 'daily', 'weekly', 'unknown'],
        describe() {
            return {
                providerId: id, label, description: 'Fake provider for tests',
                readOnly: true, sourceType: 'fake', fake: true,
                quotaTypes: ['five_hour', 'daily', 'weekly', 'unknown'],
                catalog: { models: [{ modelId: 'fake-model', label: 'Fake model' }], verified: false },
                catalogVerified: false
            };
        },
        async collect({ now = new Date().toISOString() } = {}) {
            if (failure) {
                const error = new Error(failure.message || 'injected provider failure');
                error.code = failure.code || 'USAGE_PROVIDER_CRASHED';
                throw error;
            }
            const rows = observations || defaults;
            return {
                status: 'ok', reason: null, sourceType: 'fake', confidence: 'high',
                observations: rows.map((row) => ({ ...row, observedAt: row.observedAt || now, sourceType: 'fake' }))
            };
        }
    };
}

module.exports = { createFakeUsageProvider };
