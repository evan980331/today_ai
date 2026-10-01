// P4-10 Preference System — service tests. Deterministic ids + fake clock,
// process-local store. No sleeps, no network, no LLM, no inference.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MemoryService, MemoryMemoryStore } = require('../src/services/memoryService');
const { PreferenceService, CATEGORIES } = require('../src/services/preferenceService');

const TASK_A = `task_${'a'.repeat(24)}`;
const TASK_B = `task_${'b'.repeat(24)}`;

function setup() {
    let seq = 0;
    let now = 1700000000000;
    const svc = new MemoryService({
        store: new MemoryMemoryStore(),
        now: () => now,
        idGen: () => `memory_${(++seq).toString(16).padStart(24, '0')}`
    });
    const prefs = new PreferenceService({ memories: svc });
    return { svc, prefs, advance: (ms) => { now += ms; } };
}

function base(over = {}) {
    return {
        ownerId: 'alice', category: 'response_style', value: 'keep answers short',
        content: 'User prefers short answers.', source: 'user_explicit', ...over
    };
}

describe('preference: creation', () => {
    let svc;
    let prefs;
    let advance;
    beforeEach(() => { ({ svc, prefs, advance } = setup()); });
    it('creates an explicit preference with defaults', async () => {
        const p = await prefs.createPreference(base());
        assert.equal(p.type, 'preference');
        assert.equal(p.preference.state, 'active');
        assert.equal(p.preference.explicit, true);
        assert.equal(p.preference.confidence, 1.0);
        assert.equal(p.scope, 'global');
        assert.equal(p.version, 1);
    });
    it('creates confirmed and imported preferences', async () => {
        const c = await prefs.createPreference(base({ source: 'user_confirmed' }));
        assert.equal(c.preference.explicit, true);
        const i = await prefs.createPreference(base({ source: 'imported', explicit: false, confidence: 0.7 }));
        assert.equal(i.preference.explicit, false);
        assert.equal(i.preference.confidence, 0.7);
    });
    it('rejects unknown categories', async () => {
        await assert.rejects(() => prefs.createPreference(base({ category: 'personality' })), (e) => e.code === 'PREFERENCE_INVALID_CATEGORY');
        await assert.rejects(() => prefs.createPreference(base({ category: '' })), (e) => e.code === 'PREFERENCE_INVALID_CATEGORY');
    });
    it('rejects inferred and automatic sources', async () => {
        for (const source of ['model_inferred', 'behavior_inferred', 'automatic', 'guessed']) {
            await assert.rejects(() => prefs.createPreference(base({ source })), (e) => e.code === 'PREFERENCE_INVALID_SOURCE');
        }
    });
    it('rejects invalid confidence', async () => {
        await assert.rejects(() => prefs.createPreference(base({ source: 'imported', confidence: 1.5 })), (e) => e.code === 'PREFERENCE_INVALID_CONFIDENCE');
        await assert.rejects(() => prefs.createPreference(base({ source: 'imported', confidence: -0.1 })), (e) => e.code === 'PREFERENCE_INVALID_CONFIDENCE');
        await assert.rejects(() => prefs.createPreference(base({ source: 'imported' })), (e) => e.code === 'PREFERENCE_INVALID_CONFIDENCE');
        await assert.rejects(() => prefs.createPreference(base({ confidence: 'high' })), (e) => e.code === 'PREFERENCE_INVALID_CONFIDENCE');
    });
    it('rejects invalid explicit flags', async () => {
        await assert.rejects(() => prefs.createPreference(base({ explicit: false })), (e) => e.code === 'PREFERENCE_INVALID_EXPLICIT');
        await assert.rejects(() => prefs.createPreference(base({ source: 'imported', confidence: 0.5, explicit: 'yes' })), (e) => e.code === 'PREFERENCE_INVALID_EXPLICIT');
    });
    it('rejects empty value and invalid content', async () => {
        await assert.rejects(() => prefs.createPreference(base({ value: '   ' })), (e) => e.code === 'PREFERENCE_INVALID_VALUE');
        await assert.rejects(() => prefs.createPreference(base({ value: 'x'.repeat(1001) })), (e) => e.code === 'PREFERENCE_INVALID_VALUE');
        await assert.rejects(() => prefs.createPreference(base({ content: '' })), (e) => e.code === 'MEMORY_INVALID_CONTENT');
    });
    it('supports all documented categories', async () => {
        assert.ok(CATEGORIES.length >= 7);
        for (const category of CATEGORIES) {
            const p = await prefs.createPreference(base({ category, value: `v-${category}` }));
            assert.equal(p.preference.category, category);
        }
    });
});

describe('preference: scope and isolation', () => {
    let svc;
    let prefs;
    let advance;
    beforeEach(() => { ({ svc, prefs, advance } = setup()); });
    it('derives workspace conversation and task scopes', async () => {
        assert.equal((await prefs.createPreference(base({ workspaceId: 'ws_1' }))).scope, 'workspace');
        assert.equal((await prefs.createPreference(base({ conversationId: 'conversation-c1' }))).scope, 'conversation');
        assert.equal((await prefs.createPreference(base({ taskId: TASK_A }))).scope, 'task');
    });
    it('isolates owners on get and list', async () => {
        const p = await prefs.createPreference(base());
        await assert.rejects(() => prefs.getPreference('bob', p.memoryId), (e) => e.code === 'PREFERENCE_NOT_FOUND');
        const r = await prefs.retrievePreferences({ ownerId: 'bob' });
        assert.equal(r.preferences.length, 0);
    });
    it('rejects non-preference memories', async () => {
        const m = await svc.createMemory({ ownerId: 'alice', type: 'fact', content: 'just a fact' });
        await assert.rejects(() => prefs.getPreference('alice', m.memoryId), (e) => e.code === 'PREFERENCE_NOT_FOUND');
    });
    it('degrades task scope when the relation is unverifiable', async () => {
        const s2 = setup();
        s2.prefs.taskLookup = async () => ({ taskId: TASK_A, ownerId: 'alice', workspaceId: 'ws_other' });
        const p = await s2.prefs.createPreference(base({ taskId: TASK_A }));
        assert.equal(p.scope, 'task');
        const r = await s2.prefs.retrievePreferences({ ownerId: 'alice', workspaceId: 'ws_1', taskId: TASK_A });
        assert.equal(r.preferences.length, 0);
    });
});

describe('preference: precedence', () => {
    let svc;
    let prefs;
    let advance;
    beforeEach(() => { ({ svc, prefs, advance } = setup()); });
    it('ranks task > conversation > workspace > global', async () => {
        await prefs.createPreference(base({ value: 'global' }));
        await prefs.createPreference(base({ value: 'ws', workspaceId: 'ws_1' }));
        await prefs.createPreference(base({ value: 'conv', conversationId: 'conversation-c1' }));
        await prefs.createPreference(base({ value: 'task', taskId: TASK_A }));
        const r = await prefs.retrievePreferences({ ownerId: 'alice', workspaceId: 'ws_1', conversationId: 'conversation-c1', taskId: TASK_A });
        // Same category+distinct scopes are all effective (no conflict across scopes).
        assert.deepEqual(r.preferences.map((p) => p.preference.value), ['task', 'conv', 'ws', 'global']);
    });
    it('resolves same-scope same-category conflicts deterministically', async () => {
        await prefs.createPreference(base({ value: 'first-en' }));
        await prefs.createPreference(base({ value: 'second-en' }));
        const r = await prefs.retrievePreferences({ ownerId: 'alice' });
        assert.equal(r.preferences.length, 1);
        assert.equal(r.conflictsResolved, 1);
    });
    it('explicit beats imported on conflict', async () => {
        await prefs.createPreference(base({ value: 'imported val', source: 'imported', explicit: false, confidence: 0.9 }));
        await prefs.createPreference(base({ value: 'explicit val' }));
        const r = await prefs.retrievePreferences({ ownerId: 'alice' });
        assert.equal(r.preferences[0].preference.value, 'explicit val');
    });
    it('higher confidence wins among imported', async () => {
        await prefs.createPreference(base({ value: 'low', source: 'imported', explicit: false, confidence: 0.4 }));
        await prefs.createPreference(base({ value: 'high', source: 'imported', explicit: false, confidence: 0.8 }));
        const r = await prefs.retrievePreferences({ ownerId: 'alice' });
        assert.equal(r.preferences[0].preference.value, 'high');
    });
    it('newer update wins, memoryId breaks full ties', async () => {
        const a = await prefs.createPreference(base({ value: 'a' }));
        advance(1000);
        await prefs.updatePreference('alice', a.memoryId, { value: 'a2' }, 1);
        await prefs.createPreference(base({ value: 'b' }));
        const r = await prefs.retrievePreferences({ ownerId: 'alice' });
        assert.equal(r.preferences[0].preference.value, 'a2');
        // Full tie: same timestamp falls back to memoryId asc.
        const s2 = setup();
        await s2.prefs.createPreference(base({ value: 'x1' }));
        await s2.prefs.createPreference(base({ value: 'x2' }));
        const r2 = await s2.prefs.retrievePreferences({ ownerId: 'alice' });
        assert.equal(r2.preferences[0].preference.value, 'x1');
    });
    it('ordering is repeatable', async () => {
        await prefs.createPreference(base({ value: 'one' }));
        await prefs.createPreference(base({ value: 'two', importance: 5 }));
        const a = await prefs.retrievePreferences({ ownerId: 'alice', includeRevoked: true });
        const b = await prefs.retrievePreferences({ ownerId: 'alice', includeRevoked: true });
        assert.deepEqual(a.preferences.map((p) => p.memoryId), b.preferences.map((p) => p.memoryId));
    });
});

describe('preference: replacement', () => {
    let svc;
    let prefs;
    let advance;
    beforeEach(() => { ({ svc, prefs, advance } = setup()); });
    it('replaces: old state replaced, new active, history preserved', async () => {
        const old = await prefs.createPreference(base({ value: 'zh-TW', category: 'language' }));
        const { old: marked, new: created } = await prefs.replacePreference('alice', old.memoryId, { value: 'en-US', content: 'User now prefers English.' }, 1);
        assert.equal(marked.preference.state, 'replaced');
        assert.equal(created.preference.state, 'active');
        assert.equal(created.preference.value, 'en-US');
        const hist = await prefs.retrievePreferences({ ownerId: 'alice', includeRevoked: true });
        assert.equal(hist.totalCandidates, 2);
        const eff = await prefs.retrievePreferences({ ownerId: 'alice' });
        assert.equal(eff.preferences[0].preference.value, 'en-US');
    });
    it('rejects stale and missing versions', async () => {
        const old = await prefs.createPreference(base());
        await assert.rejects(() => prefs.replacePreference('alice', old.memoryId, { value: 'x' }, 99), (e) => e.code === 'PREFERENCE_VERSION_CONFLICT');
        await assert.rejects(() => prefs.replacePreference('alice', old.memoryId, { value: 'x' }), (e) => e.code === 'PREFERENCE_VERSION_CONFLICT');
    });
    it('rejects cross-owner replacement', async () => {
        const old = await prefs.createPreference(base());
        await assert.rejects(() => prefs.replacePreference('bob', old.memoryId, { value: 'x' }, 1), (e) => e.code === 'PREFERENCE_NOT_FOUND');
    });
    it('rejects replacing a non-active preference', async () => {
        const old = await prefs.createPreference(base());
        await prefs.revokePreference('alice', old.memoryId, 1);
        const fresh = await prefs.getPreference('alice', old.memoryId);
        await assert.rejects(() => prefs.replacePreference('alice', old.memoryId, { value: 'x' }, fresh.version), (e) => e.code === 'PREFERENCE_INVALID_STATE');
    });
});

describe('preference: revocation', () => {
    let svc;
    let prefs;
    let advance;
    beforeEach(() => { ({ svc, prefs, advance } = setup()); });
    it('revokes: state revoked and memory archived', async () => {
        const p = await prefs.createPreference(base());
        const revoked = await prefs.revokePreference('alice', p.memoryId, 1);
        assert.equal(revoked.preference.state, 'revoked');
        assert.equal((await svc.getMemory('alice', p.memoryId)).status, 'archived');
    });
    it('revoked preferences leave the effective set but stay in history', async () => {
        const p = await prefs.createPreference(base());
        await prefs.revokePreference('alice', p.memoryId, 1);
        assert.equal((await prefs.retrievePreferences({ ownerId: 'alice' })).preferences.length, 0);
        const hist = await prefs.retrievePreferences({ ownerId: 'alice', includeRevoked: true });
        assert.equal(hist.preferences.length, 0); // archived lifecycle is not listable
        assert.equal((await prefs.getPreference('alice', p.memoryId)).preference.state, 'revoked');
    });
    it('rejects stale revoke versions', async () => {
        const p = await prefs.createPreference(base());
        await assert.rejects(() => prefs.revokePreference('alice', p.memoryId, 99), (e) => e.code === 'PREFERENCE_VERSION_CONFLICT');
        assert.equal((await prefs.getPreference('alice', p.memoryId)).preference.state, 'active');
    });
    it('repeat revoke is idempotent', async () => {
        const p = await prefs.createPreference(base());
        await prefs.revokePreference('alice', p.memoryId, 1);
        const again = await prefs.revokePreference('alice', p.memoryId);
        assert.equal(again.preference.state, 'revoked');
    });
});

describe('preference: retrieval filters', () => {
    let svc;
    let prefs;
    let advance;
    beforeEach(() => { ({ svc, prefs, advance } = setup()); });
    it('filters by category and scope', async () => {
        await prefs.createPreference(base({ category: 'language', value: 'zh-TW' }));
        await prefs.createPreference(base({ category: 'language', value: 'en-ws', workspaceId: 'ws_1' }));
        const c = await prefs.retrievePreferences({ ownerId: 'alice', category: 'language' });
        assert.equal(c.preferences.length, 1);
        const w = await prefs.retrievePreferences({ ownerId: 'alice', workspaceId: 'ws_1', category: 'language' });
        assert.equal(w.preferences.length, 2);
    });
    it('rejects invalid includeRevoked and category', async () => {
        await assert.rejects(() => prefs.retrievePreferences({ ownerId: 'alice', includeRevoked: 'yes' }), (e) => e.code === 'PREFERENCE_INVALID_STATE');
        await assert.rejects(() => prefs.retrievePreferences({ ownerId: 'alice', category: 'mood' }), (e) => e.code === 'PREFERENCE_INVALID_CATEGORY');
    });
    it('supports tags and importance passthrough', async () => {
        const p = await prefs.createPreference(base({ tags: ['a', 'b'], importance: 5 }));
        assert.deepEqual(p.metadata.tags, ['a', 'b']);
        assert.equal(p.importance, 5);
        const u = await prefs.updatePreference('alice', p.memoryId, { tags: ['c'] }, 1);
        assert.deepEqual(u.metadata.tags, ['c']);
        const cleared = await prefs.updatePreference('alice', p.memoryId, { tags: null }, 2);
        assert.ok(!('tags' in cleared.metadata));
        await assert.rejects(() => prefs.createPreference(base({ importance: 9 })), (e) => e.code === 'MEMORY_INVALID_IMPORTANCE');
    });
    it('replace inherits scope and category by default', async () => {
        const old = await prefs.createPreference(base({ category: 'language', value: 'zh-TW', workspaceId: 'ws_1' }));
        const { new: created } = await prefs.replacePreference('alice', old.memoryId, { value: 'en-US' }, 1);
        assert.equal(created.workspaceId, 'ws_1');
        assert.equal(created.preference.category, 'language');
        assert.equal(created.scope, 'workspace');
    });
    it('replace supports category override', async () => {
        const old = await prefs.createPreference(base({ category: 'language', value: 'zh-TW' }));
        const { new: created } = await prefs.replacePreference('alice', old.memoryId, { category: 'formatting', value: 'tabs' }, 1);
        assert.equal(created.preference.category, 'formatting');
    });
    it('retrieve honors limit with truncation flag', async () => {
        await prefs.createPreference(base({ category: 'language', value: 'a' }));
        await prefs.createPreference(base({ category: 'formatting', value: 'b' }));
        const r = await prefs.retrievePreferences({ ownerId: 'alice', limit: 1 });
        assert.equal(r.returnedCount, 1);
        assert.equal(r.truncated, true);
        assert.equal(r.totalCandidates, 2);
    });
    it('listPreferences mirrors retrievePreferences', async () => {
        await prefs.createPreference(base());
        const a = await prefs.listPreferences({ ownerId: 'alice' });
        const b = await prefs.retrievePreferences({ ownerId: 'alice' });
        assert.deepEqual(a.preferences.map((p) => p.memoryId), b.preferences.map((p) => p.memoryId));
    });
    it('update validates fields and CAS', async () => {
        const p = await prefs.createPreference(base());
        const u = await prefs.updatePreference('alice', p.memoryId, { value: 'longer answers', confidence: 0.9 }, 1);
        assert.equal(u.preference.value, 'longer answers');
        assert.equal(u.version, 2);
        await assert.rejects(() => prefs.updatePreference('alice', p.memoryId, { value: 'stale' }, 1), (e) => e.code === 'PREFERENCE_VERSION_CONFLICT');
        await assert.rejects(() => prefs.updatePreference('alice', p.memoryId, {}, 2), (e) => e.code === 'PREFERENCE_INVALID_VALUE');
        await assert.rejects(() => prefs.updatePreference('alice', p.memoryId, { confidence: 2 }, 2), (e) => e.code === 'PREFERENCE_INVALID_CONFIDENCE');
    });
});
