/**
 * Read-only Computer Use usage provider (bridge, not a P10 dependency).
 *
 * When an App only shows its usage inside its own UI, the operator can run one
 * explicitly approved read-only Computer Use step and hand the *observed rows*
 * to this provider. The bridge:
 *
 * - has no import from the P10 computer-use services, so usage monitoring and
 *   Computer Use stay decoupled;
 * - returns `unavailable` unless a read function is injected AND the caller
 *   opted in (`allowRead: true`);
 * - accepts only structured observations; it never stores a screenshot and
 *   never parses free text into numbers;
 * - marks every row `sourceType: 'computer_use'` so the dashboard shows where
 *   it came from.
 */
function createComputerUseReadOnlyProvider({ readScreen = null, allowRead = false, label = 'Computer Use (read-only)' } = {}) {
    return {
        id: 'computer_use_readonly',
        label,
        readOnly: true,
        description: '由已核准的唯讀 Computer Use 步驟取得 App 用量畫面（需人工注入 readScreen）',
        sourceType: 'computer_use',
        quotaTypes: ['five_hour', 'daily', 'weekly', 'monthly', 'session', 'unknown'],
        describe() {
            return {
                providerId: 'computer_use_readonly',
                label,
                description: 'Read-only bridge from an approved Computer Use screen capture',
                readOnly: true,
                sourceType: 'computer_use',
                fake: false,
                quotaTypes: ['five_hour', 'daily', 'weekly', 'monthly', 'session', 'unknown'],
                catalog: { models: [], verified: false },
                catalogVerified: false,
                enabled: allowRead === true && typeof readScreen === 'function'
            };
        },
        async collect({ now = new Date().toISOString() } = {}) {
            if (allowRead !== true || typeof readScreen !== 'function') {
                return {
                    status: 'unavailable',
                    code: 'USAGE_COMPUTER_BRIDGE_DISABLED',
                    reason: 'computer_use_bridge_not_configured',
                    sourceType: 'computer_use',
                    observations: []
                };
            }
            const out = await readScreen({ purpose: 'usage_read_only' });
            if (!out || !Array.isArray(out.observations)) {
                return {
                    status: 'unavailable',
                    code: 'USAGE_COMPUTER_BRIDGE_EMPTY',
                    reason: 'no_observations',
                    sourceType: 'computer_use',
                    observations: []
                };
            }
            return {
                status: 'ok', reason: null, sourceType: 'computer_use', confidence: out.confidence || 'medium',
                observations: out.observations.map((row) => ({
                    ...row,
                    observedAt: row.observedAt || out.observedAt || now,
                    sourceType: 'computer_use',
                    detail: { ...(row.detail || {}), readOnly: true }
                }))
            };
        }
    };
}

module.exports = { createComputerUseReadOnlyProvider };
