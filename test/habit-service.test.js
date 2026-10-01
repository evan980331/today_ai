// P4-11 Habit Observation — service tests. Deterministic ids + fake clock,
// process-local stores. No sleeps, no network, no LLM, no inference.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MemoryService, MemoryMemoryStore } = require('../src/services/memoryService');
const { PreferenceService } = require('../src/services/preferenceService');
const { HabitService, ObservationStore, HabitStore, CATEGORIES, SIGNALS, confidenceFor } = require('../src/services/habitService');

const TASK_A = `task_${'a'.repeat(24)}`;

function setup() {
    let seq = 0;
    let hseq = 0;
    let now = 1700000000000;
    const memSvc = new MemoryService({
        store: new MemoryMemoryStore(),
        now: () => now,
        idGen: () => `memory_${(++seq).toString(16).padStart(24, '0')}`
    });
    const prefs = new PreferenceService({ memories: memSvc });
    const habits = new HabitService({
        observationStore: new ObservationStore(),
        habitStore: new HabitStore(),
        now: () => now,
        idGen: (prefix) => `${prefix}_${(++hseq).toString(16).padStart(24, '0')}`,
        preferenceService: prefs
    });
    return { memSvc, prefs, habits, advance: (ms) => { now += ms; } };
}

function obs(over = {}) {
    return {
        ownerId: 'alice', category: 'response_style', signal: 'requested_shorter',
        value: true, source: 'user_message', ...over
    };
}

async function repeat(habits, n, over = {}) {
    for (let i = 0; i < n; i += 1) {
        await habits.recordObservation(obs(over));
    }
}

describe('habit: observation recording', () => {
    let habits;
    let advance;
    beforeEach(() => { ({ habits, advance } = setup()); });
    it('records a structured observation with server-derived scope', async () => {
        const r = await habits.recordObservation(obs());
        assert.match(r.observationId, /^obs_[0-9a-f]{24}$/);
        assert.equal(r.ownerId, 'alice');
        assert.equal(r.scope, 'global');
        assert.ok(r.observedAt);
        assert.ok(r.createdAt);
    });
    it('accepts all documented categories signals and sources', async () => {
        assert.ok(CATEGORIES.length >= 7);
        assert.ok(SIGNALS.length >= 8);
        for (const source of ['user_action', 'user_message', 'tool_result', 'explicit_feedback']) {
            const r = await habits.recordObservation(obs({ source, value: 'x' }));
            assert.equal(r.source, source);
        }
    });
    it('rejects unknown category signal and source', async () => {
        await assert.rejects(() => habits.recordObservation(obs({ category: 'personality' })), (e) => e.code === 'HABIT_INVALID_CATEGORY');
        await assert.rejects(() => habits.recordObservation(obs({ signal: 'seems_tired' })), (e) => e.code === 'HABIT_INVALID_SIGNAL');
        await assert.rejects(() => habits.recordObservation(obs({ source: 'guessed' })), (e) => e.code === 'HABIT_INVALID_SOURCE');
    });
    it('rejects psychology and inference sources explicitly', async () => {
        for (const source of ['model_inference', 'automatic_psychology', 'personality', 'model_inferred', 'automatic']) {
            await assert.rejects(() => habits.recordObservation(obs({ source })), (e) => e.code === 'HABIT_INVALID_SOURCE');
        }
    });
    it('rejects unstructured values', async () => {
        await assert.rejects(() => habits.recordObservation(obs({ value: { essay: 'long' } })), (e) => e.code === 'HABIT_INVALID_VALUE');
        await assert.rejects(() => habits.recordObservation(obs({ value: ['a'] })), (e) => e.code === 'HABIT_INVALID_VALUE');
        await assert.rejects(() => habits.recordObservation(obs({ value: 'x'.repeat(201) })), (e) => e.code === 'HABIT_INVALID_VALUE');
        await assert.rejects(() => habits.recordObservation(obs({ value: '   ' })), (e) => e.code === 'HABIT_INVALID_VALUE');
        await assert.rejects(() => habits.recordObservation(obs({ value: NaN })), (e) => e.code === 'HABIT_INVALID_VALUE');
    });
    it('rejects credential-like values and metadata', async () => {
        await assert.rejects(() => habits.recordObservation(obs({ value: 'password= hunter2hunter' })), (e) => e.code === 'HABIT_SECRET_CONTENT');
        await assert.rejects(() => habits.recordObservation(obs({ value: true, metadata: { note: 'api_key: sk-abcdefgh12345678' } })), (e) => e.code === 'HABIT_SECRET_CONTENT');
        const ok = await habits.recordObservation(obs({ value: true, metadata: { attempt: 3, tool: 'git_status' } }));
        assert.deepEqual(ok.metadata, { attempt: 3, tool: 'git_status' });
    });
    it('rejects oversized executable metadata and future timestamps', async () => {
        await assert.rejects(() => habits.recordObservation(obs({ metadata: { blob: 'z'.repeat(3000) } })), (e) => e.code === 'HABIT_INVALID_METADATA');
        await assert.rejects(() => habits.recordObservation(obs({ metadata: [] })), (e) => e.code === 'HABIT_INVALID_METADATA');
        await assert.rejects(() => habits.recordObservation(obs({ observedAt: new Date(1900000000000).toISOString() })), (e) => e.code === 'HABIT_INVALID_VALUE');
        await assert.rejects(() => habits.recordObservation(obs({ observedAt: 'not-a-date' })), (e) => e.code === 'HABIT_INVALID_VALUE');
    });
    it('accepts numeric values and explicit past timestamps', async () => {
        const r = await habits.recordObservation(obs({ value: 3, observedAt: new Date(1699999999000).toISOString() }));
        assert.equal(r.value, 3);
        assert.equal(r.observedAt, new Date(1699999999000).toISOString());
        const c = await habits.recordObservation(obs({ conversationId: 'conversation-x1' }));
        assert.equal(c.scope, 'conversation');
        await assert.rejects(() => habits.recordObservation(obs({ workspaceId: 123 })), (e) => e.code === 'MEMORY_SCOPE_INVALID');
    });
    it('derives task scope and requires owner', async () => {
        const r = await habits.recordObservation(obs({ taskId: TASK_A }));
        assert.equal(r.scope, 'task');
        await assert.rejects(() => habits.recordObservation(obs({ ownerId: '' })), (e) => e.code === 'MEMORY_FORBIDDEN');
        await assert.rejects(() => habits.recordObservation(obs({ taskId: 'bad' })), (e) => e.code === 'MEMORY_SCOPE_INVALID');
    });
});

describe('habit: listing and isolation', () => {
    let habits;
    let advance;
    beforeEach(() => { ({ habits, advance } = setup()); });
    it('filters by scope category signal with bounds', async () => {
        await habits.recordObservation(obs());
        await habits.recordObservation(obs({ workspaceId: 'ws_1', signal: 'repeated_tool', category: 'tool_usage', value: 'git_status' }));
        const all = await habits.listObservations({ ownerId: 'alice' });
        assert.equal(all.totalCandidates, 1);
        const ws = await habits.listObservations({ ownerId: 'alice', workspaceId: 'ws_1', category: 'tool_usage', signal: 'repeated_tool' });
        assert.equal(ws.returnedCount, 1);
        const none = await habits.listObservations({ ownerId: 'alice', signal: 'repeated_tool' });
        assert.equal(none.returnedCount, 0);
    });
    it('isolates owners', async () => {
        await habits.recordObservation(obs());
        const r = await habits.listObservations({ ownerId: 'bob' });
        assert.equal(r.returnedCount, 0);
    });
    it('rejects invalid category filter', async () => {
        await assert.rejects(() => habits.listObservations({ ownerId: 'alice', category: 'mood' }), (e) => e.code === 'HABIT_INVALID_CATEGORY');
        await assert.rejects(() => habits.listObservations({ ownerId: 'alice', signal: 'vibes' }), (e) => e.code === 'HABIT_INVALID_SIGNAL');
    });
    it('honors limit with truncation flag', async () => {
        await repeat(habits, 3);
        const r = await habits.listObservations({ ownerId: 'alice', limit: 2 });
        assert.equal(r.returnedCount, 2);
        assert.equal(r.truncated, true);
        await assert.rejects(() => habits.listObservations({ ownerId: 'alice', limit: 0 }), (e) => e.code === 'MEMORY_LIMIT_INVALID');
    });
});

describe('habit: pattern detection', () => {
    let habits;
    let advance;
    beforeEach(() => { ({ habits, advance } = setup()); });
    it('detects a repeated pattern with deterministic confidence', async () => {
        await repeat(habits, 10);
        const { patterns } = await habits.detectPatterns({ ownerId: 'alice' });
        assert.equal(patterns.length, 1);
        assert.equal(patterns[0].count, 10);
        assert.equal(patterns[0].confidence, 0.82);
        assert.deepEqual(patterns[0].observationIds, [...patterns[0].observationIds].sort());
    });
    it('requires minOccurrences and separates values', async () => {
        await repeat(habits, 2);
        assert.equal((await habits.detectPatterns({ ownerId: 'alice' })).totalPatterns, 0);
        await habits.recordObservation(obs({ value: false }));
        await habits.recordObservation(obs({ value: false }));
        await habits.recordObservation(obs({ value: false }));
        const { patterns } = await habits.detectPatterns({ ownerId: 'alice' });
        // true×2 below threshold, false×3 forms a pattern.
        assert.equal(patterns.length, 1);
        assert.equal(patterns[0].value, false);
    });
    it('separates scopes and rejects bad bounds', async () => {
        await repeat(habits, 3);
        await repeat(habits, 3, { workspaceId: 'ws_1' });
        const { patterns } = await habits.detectPatterns({ ownerId: 'alice' });
        assert.equal(patterns.length, 1); // unscoped call sees global only
        const ws = await habits.detectPatterns({ ownerId: 'alice', workspaceId: 'ws_1' });
        assert.equal(ws.patterns.length, 2);
        await assert.rejects(() => habits.detectPatterns({ ownerId: 'alice', minOccurrences: 1 }), (e) => e.code === 'MEMORY_LIMIT_INVALID');
        await assert.rejects(() => habits.detectPatterns({ ownerId: 'alice', minOccurrences: 99 }), (e) => e.code === 'MEMORY_LIMIT_INVALID');
    });
    it('is deterministic across runs and honors category filter', async () => {
        await repeat(habits, 4);
        await repeat(habits, 4, { category: 'tool_usage', signal: 'repeated_tool', value: 'git_status' });
        const a = await habits.detectPatterns({ ownerId: 'alice' });
        const b = await habits.detectPatterns({ ownerId: 'alice' });
        assert.deepEqual(a, b);
        const f = await habits.detectPatterns({ ownerId: 'alice', category: 'tool_usage' });
        assert.equal(f.patterns.length, 1);
    });
    it('normalizes values case-insensitively and honors custom thresholds', async () => {
        await habits.recordObservation(obs({ value: 'Concise' }));
        await habits.recordObservation(obs({ value: 'concise' }));
        await habits.recordObservation(obs({ value: 'CONCISE' }));
        const { patterns } = await habits.detectPatterns({ ownerId: 'alice' });
        assert.equal(patterns.length, 1);
        assert.equal(patterns[0].count, 3);
        assert.ok(patterns[0].firstObservedAt <= patterns[0].lastObservedAt);
        const strict = await habits.detectPatterns({ ownerId: 'alice', minOccurrences: 5 });
        assert.equal(strict.totalPatterns, 0);
    });
    it('confidence helper is bounded and monotonic', async () => {
        assert.equal(confidenceFor(10), 0.82);
        assert.ok(confidenceFor(3) < confidenceFor(10));
        assert.ok(confidenceFor(1000) <= 0.95);
    });
});

describe('habit: candidates and lifecycle', () => {
    let habits;
    let advance;
    beforeEach(() => { ({ habits, advance } = setup()); });
    it('proposes candidates idempotently', async () => {
        await repeat(habits, 3);
        const first = await habits.proposeHabitCandidates({ ownerId: 'alice' });
        assert.equal(first.createdCount, 1);
        assert.match(first.created[0].habitId, /^habit_[0-9a-f]{24}$/);
        assert.equal(first.created[0].state, 'candidate');
        const second = await habits.proposeHabitCandidates({ ownerId: 'alice' });
        assert.equal(second.createdCount, 0);
        assert.equal(second.skippedCount, 1);
        assert.equal(second.skipped[0].reason, 'already-tracked');
    });
    it('confirms explicitly with CAS', async () => {
        await repeat(habits, 3);
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice' });
        const c = await habits.confirmHabit('alice', created[0].habitId, 1);
        assert.equal(c.state, 'confirmed');
        assert.ok(c.confirmedAt);
        assert.equal(c.version, 2);
        await assert.rejects(() => habits.confirmHabit('alice', created[0].habitId, 1), (e) => e.code === 'HABIT_VERSION_CONFLICT');
    });
    it('rejects revokes and archives with state guards', async () => {
        await repeat(habits, 3);
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice' });
        const id = created[0].habitId;
        await assert.rejects(() => habits.confirmHabit('alice', id), (e) => e.code === 'HABIT_VERSION_CONFLICT');
        const rej = await habits.rejectHabit('alice', id, 1);
        assert.equal(rej.state, 'rejected');
        await assert.rejects(() => habits.confirmHabit('alice', id, 2), (e) => e.code === 'HABIT_INVALID_STATE');
        const arch = await habits.archiveHabit('alice', id, 2);
        assert.equal(arch.state, 'archived');
        await assert.rejects(() => habits.revokeHabit('alice', id, 3), (e) => e.code === 'HABIT_INVALID_STATE');
    });
    it('revokes confirmed habits and lists by state', async () => {
        await repeat(habits, 3);
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice' });
        await habits.confirmHabit('alice', created[0].habitId, 1);
        const rev = await habits.revokeHabit('alice', created[0].habitId, 2);
        assert.equal(rev.state, 'revoked');
        const listed = await habits.listHabits({ ownerId: 'alice', state: 'revoked' });
        assert.equal(listed.returnedCount, 1);
        await assert.rejects(() => habits.listHabits({ ownerId: 'alice', state: 'vibes' }), (e) => e.code === 'HABIT_INVALID_STATE');
        await assert.rejects(() => habits.getHabit('alice', `habit_${'f'.repeat(24)}`), (e) => e.code === 'HABIT_NOT_FOUND');
        await assert.rejects(() => habits.getHabit('bob', created[0].habitId), (e) => e.code === 'HABIT_NOT_FOUND');
    });
    it('archives directly from candidate and guards versions', async () => {
        await repeat(habits, 3);
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice' });
        const arch = await habits.archiveHabit('alice', created[0].habitId, 1);
        assert.equal(arch.state, 'archived');
        await assert.rejects(() => habits.confirmHabit('alice', created[0].habitId), (e) => e.code === 'HABIT_VERSION_CONFLICT');
        await assert.rejects(() => habits.getHabit('alice', 'nope'), (e) => e.code === 'HABIT_NOT_FOUND');
        const scoped = await habits.listHabits({ ownerId: 'alice', limit: 1 });
        assert.equal(scoped.returnedCount, 1);
        assert.equal(scoped.truncated, false);
    });
    it('confirmation never creates a preference by itself', async () => {
        const s2 = setup();
        await repeat(s2.habits, 3);
        const { created } = await s2.habits.proposeHabitCandidates({ ownerId: 'alice' });
        await s2.habits.confirmHabit('alice', created[0].habitId, 1);
        assert.equal((await s2.prefs.retrievePreferences({ ownerId: 'alice' })).returnedCount, 0);
        assert.equal((await s2.memSvc.listMemories('alice')).length, 0);
    });
});

describe('habit: promotion to preference', () => {
    let memSvc;
    let prefs;
    let habits;
    let advance;
    beforeEach(() => { ({ memSvc, prefs, habits, advance } = setup()); });
    async function confirmed() {
        await repeat(habits, 3);
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice' });
        return habits.confirmHabit('alice', created[0].habitId, 1);
    }
    it('promotes explicitly through PreferenceService', async () => {
        const c = await confirmed();
        const { habit, preference } = await habits.promoteHabitToPreference('alice', c.habitId, {
            category: 'response_style', content: 'User confirmed concise responses.'
        }, 2);
        assert.equal(preference.preference.source, 'user_confirmed');
        assert.equal(preference.preference.value, 'true');
        assert.equal(habit.preferenceMemoryId, preference.memoryId);
        const eff = await prefs.retrievePreferences({ ownerId: 'alice' });
        assert.equal(eff.preferences.length, 1);
    });
    it('rejects double promotion and unconfirmed promotion', async () => {
        const c = await confirmed();
        await habits.promoteHabitToPreference('alice', c.habitId, { category: 'response_style', content: 'ok' }, 2);
        await assert.rejects(() => habits.promoteHabitToPreference('alice', c.habitId, { category: 'response_style', content: 'ok' }, 2), (e) => e.code === 'HABIT_INVALID_STATE');
        await repeat(habits, 3, { category: 'tool_usage', signal: 'repeated_tool', value: 'git_status' });
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice', category: 'tool_usage' });
        await assert.rejects(() => habits.promoteHabitToPreference('alice', created[0].habitId, { category: 'response_style', content: 'x' }, 1), (e) => e.code === 'HABIT_INVALID_STATE');
    });
    it('leaves the habit untouched when preference creation fails', async () => {
        const c = await confirmed();
        // tool_usage has no preference category and no override given.
        await repeat(habits, 3, { category: 'tool_usage', signal: 'repeated_tool', value: 'git_status' });
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice', category: 'tool_usage' });
        const tool = await habits.confirmHabit('alice', created[0].habitId, 1);
        await assert.rejects(() => habits.promoteHabitToPreference('alice', tool.habitId, { content: 'x' }, 2), (e) => e.code === 'PREFERENCE_INVALID_CATEGORY');
        const fresh = await habits.getHabit('alice', tool.habitId);
        assert.equal(fresh.preferenceMemoryId, null);
        assert.equal(fresh.state, 'confirmed');
        void c;
    });
    it('promotes with value override and stale version guard', async () => {
        const c = await confirmed();
        const { preference } = await habits.promoteHabitToPreference('alice', c.habitId, {
            category: 'response_style', value: 'concise', content: 'Confirmed concise.', confidence: 0.9
        }, 2);
        assert.equal(preference.preference.value, 'concise');
        assert.equal(preference.preference.confidence, 0.9);
        await repeat(habits, 3, { category: 'workflow', signal: 'repeated_workflow', value: 'ship-it' });
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice', category: 'workflow' });
        const w = await habits.confirmHabit('alice', created[0].habitId, 1);
        await assert.rejects(() => habits.promoteHabitToPreference('alice', w.habitId, { category: 'workflow', content: 'x' }, 1), (e) => e.code === 'HABIT_VERSION_CONFLICT');
    });
    it('requires expectedVersion for promotion', async () => {
        const c = await confirmed();
        await assert.rejects(() => habits.promoteHabitToPreference('alice', c.habitId, { category: 'response_style', content: 'x' }), (e) => e.code === 'HABIT_VERSION_CONFLICT');
        await assert.rejects(() => habits.promoteHabitToPreference('bob', c.habitId, { category: 'response_style', content: 'x' }, 2), (e) => e.code === 'HABIT_NOT_FOUND');
    });
});
