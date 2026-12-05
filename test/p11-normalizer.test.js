const test = require('node:test');
const assert = require('node:assert');
const {
    normalizeObservation, normalizeObservations, cycleKeyOf
} = require('../src/services/usage/normalizer');

const NOW = '2026-12-04T09:00:00.000Z';

test.describe('P11.1 usage normalizer', () => {
    test('1. a full observation keeps every field and its unit separate', () => {
        const obs = normalizeObservation('claude_code', {
            modelId: 'account', quotaType: 'weekly', usageValue: 40, limitValue: 100, usageUnit: 'percent',
            resetAt: '2026-12-08T00:00:00Z', resetType: 'weekly', confidence: 'high',
            sourceType: 'local_file', accountLabel: 'work', detail: { plan: 'max' }
        }, { ownerId: 'o', now: NOW });
        assert.strictEqual(obs.usageValue, 40);
        assert.strictEqual(obs.usageUnit, 'percent');
        assert.strictEqual(obs.usagePercent, 40);
        assert.strictEqual(obs.remainingValue, 60);
        assert.strictEqual(obs.quotaType, 'weekly');
        assert.strictEqual(obs.resetAt, '2026-12-08T00:00:00.000Z');
        assert.strictEqual(obs.cycleKey, 'weekly|2026-12-08T00:00:00.000Z');
        assert.strictEqual(obs.confidence, 'high');
        assert.strictEqual(obs.accountLabel, 'work');
        assert.deepStrictEqual(obs.detail, { plan: 'max' });
    });

    test('2. percent is never invented without both a used and a limit value', () => {
        const noPercent = normalizeObservation('freebuff', {
            modelId: 'gpt-luna', quotaType: 'daily', remainingValue: 3, remainingUnit: 'hours', usageUnit: 'hours'
        }, { ownerId: 'o', now: NOW });
        assert.strictEqual(noPercent.usagePercent, null);
        assert.strictEqual(noPercent.usageValue, null);

        const nothing = normalizeObservation('freebuff', { modelId: 'gpt-luna', quotaType: 'daily' }, { ownerId: 'o', now: NOW });
        assert.strictEqual(nothing.status, 'unavailable');
        assert.strictEqual(nothing.usageValue, null);
        assert.strictEqual(nothing.usagePercent, null);
    });

    test('3. an explicit percent is clamped to 0..100 and rounded', () => {
        const obs = normalizeObservation('antigravity', { modelId: 'm', quotaType: 'weekly', usagePercent: 100, usageUnit: 'percent' }, { ownerId: 'o', now: NOW });
        assert.strictEqual(obs.usagePercent, 100);
        assert.throws(() => normalizeObservation('antigravity', { modelId: 'm', usagePercent: 120 }, { ownerId: 'o' }),
            /out of range/);
        const rounded = normalizeObservation('antigravity', { modelId: 'm', usagePercent: 33.33333 }, { ownerId: 'o', now: NOW });
        assert.strictEqual(rounded.usagePercent, 33.33);
    });

    test('4. unknown quota, unit, status, confidence and source are rejected, not guessed', () => {
        assert.throws(() => normalizeObservation('freebuff', { modelId: 'm', quotaType: 'fortnightly' }, { ownerId: 'o' }),
            /quotaType/);
        assert.throws(() => normalizeObservation('freebuff', { modelId: 'm', usageUnit: 'bananas' }, { ownerId: 'o' }),
            /usageUnit/);
        assert.throws(() => normalizeObservation('freebuff', { modelId: 'm', status: 'great' }, { ownerId: 'o' }),
            /status/);
        assert.throws(() => normalizeObservation('freebuff', { modelId: 'm', confidence: 'certain' }, { ownerId: 'o' }),
            /confidence/);
    });

    test('5. a new reset timestamp produces a new cycle key and never overwrites the old one', () => {
        const first = normalizeObservation('freebuff', { modelId: 'gpt-luna', quotaType: 'daily', percent: 10, resetAt: '2026-12-05T00:00:00Z' }, { ownerId: 'o', now: NOW });
        const second = normalizeObservation('freebuff', { modelId: 'gpt-luna', quotaType: 'daily', percent: 4, resetAt: '2026-12-06T00:00:00Z' }, { ownerId: 'o', now: NOW });
        assert.notStrictEqual(first.cycleKey, second.cycleKey);
        assert.strictEqual(cycleKeyOf({ quotaType: 'daily', resetAt: null }), 'daily|no-reset');
    });

    test('6. credentials are never stored in account labels or detail', () => {
        const obs = normalizeObservation('claude_code', {
            accountLabel: 'user@example.com', modelId: 'account', quotaType: 'weekly', percent: 5,
            detail: { plan: 'max', apiToken: 'sk-secret', cookie: 'a=b', note: 'ok' }
        }, { ownerId: 'o', now: NOW });
        assert.strictEqual(obs.accountLabel, null);
        assert.deepStrictEqual(obs.detail, { plan: 'max', note: 'ok' });
    });

    test('7. duplicate model+quota observations are refused instead of silently merged', () => {
        assert.throws(() => normalizeObservations('freebuff', [
            { modelId: 'gpt-luna', quotaType: 'daily', percent: 10 },
            { modelId: 'gpt-luna', quotaType: 'daily', percent: 20 }
        ], { ownerId: 'o', now: NOW }), /duplicate observation/);
    });

    test('8. invalid provider ids and malformed payloads are rejected', () => {
        assert.throws(() => normalizeObservation('Claude Code', { modelId: 'm' }, { ownerId: 'o' }), /providerId/);
        assert.throws(() => normalizeObservation('freebuff', 'nope', { ownerId: 'o' }), /must be an object/);
        assert.throws(() => normalizeObservation('freebuff', { modelId: 'Bad Model!' }, { ownerId: 'o' }), /modelId/);
    });

    test('9. observedAt is the provider time, never replaced by now', () => {
        const obs = normalizeObservation('freebuff', {
            modelId: 'gpt-luna', quotaType: 'daily', percent: 1, observedAt: '2026-12-01T00:00:00Z'
        }, { ownerId: 'o', now: NOW });
        assert.strictEqual(obs.observedAt, '2026-12-01T00:00:00.000Z');
    });
});
