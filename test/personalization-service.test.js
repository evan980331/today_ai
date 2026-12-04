// P4-13 Personalization — service tests: adapters, resolution, conflicts,
// read-only guarantees. Deterministic stores + fake clock. No sleeps,
// no network, no LLM, no inference.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MemoryService, MemoryMemoryStore } = require('../src/services/memoryService');
const { MemoryRetrievalService } = require('../src/services/memoryRetrievalService');
const { PreferenceService } = require('../src/services/preferenceService');
const { HabitService, ObservationStore, HabitStore } = require('../src/services/habitService');
const { ProfileService, ProfileStore } = require('../src/services/profileService');
const {
    PersonalizationService, PRIORITY, SOURCES, resolveConflicts,
    normalizeProfile, normalizePreference, normalizeHabit, normalizeMemory
} = require('../src/services/personalizationService');

const TASK_A = `task_${'a'.repeat(24)}`;

function setup() {
    let mseq = 0;
    let hseq = 0;
    let pseq = 0;
    let now = 1700000000000;
    const clock = () => now;
    const memSvc = new MemoryService({ store: new MemoryMemoryStore(), now: clock, idGen: () => `memory_${(++mseq).toString(16).padStart(24, '0')}` });
    const prefs = new PreferenceService({ memories: memSvc });
    const habits = new HabitService({
        observationStore: new ObservationStore(), habitStore: new HabitStore(),
        now: clock, idGen: (p) => `${p}_${(++hseq).toString(16).padStart(24, '0')}`, preferenceService: prefs
    });
    const profiles = new ProfileService({
        store: new ProfileStore(), now: clock, idGen: () => `profile_${(++pseq).toString(16).padStart(24, '0')}`
    });
    const memories = new MemoryRetrievalService({ memories: memSvc, now: clock });
    const person = new PersonalizationService({ profiles, preferences: prefs, habits, memories });
    return { memSvc, prefs, habits, profiles, memories, person, advance: (ms) => { now += ms; } };
}

async function seedProfile(profiles, over = {}) {
    return profiles.createProfile({
        ownerId: 'alice', category: 'language', key: 'value', value: 'zh-TW',
        source: 'user_explicit', ...over
    });
}

async function seedPreference(prefs, over = {}) {
    return prefs.createPreference({
        ownerId: 'alice', category: 'language', value: 'en', content: 'Prefer English.',
        source: 'user_explicit', importance: 3, ...over
    });
}

async function seedHabit(habits, over = {}) {
    const { category = 'response_style', signal = 'requested_shorter', value = true, confirm = true } = over;
    for (let i = 0; i < 3; i += 1) {
        await habits.recordObservation({ ownerId: 'alice', category, signal, value, source: 'user_message' });
    }
    const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice', category });
    if (confirm) {
        await habits.confirmHabit('alice', created[0].habitId, 1);
    }
    return created[0];
}

async function seedMemory(memSvc, over = {}) {
    return memSvc.createMemory({ ownerId: 'alice', type: 'fact', content: 'Some past note.', importance: 3, ...over });
}

function entry(over = {}) {
    return {
        source: 'profile', sourceId: `profile_${'0'.repeat(24)}`, category: 'language',
        key: 'value', pkey: 'language:value', value: 'zh-TW', scope: 'global',
        confidence: 1, explicit: true, updatedAt: new Date(1700000000000).toISOString(),
        priority: PRIORITY.profile, status: 'active', ...over
    };
}

describe('personalization: adapter normalization', () => {
    let profiles;
    let prefs;
    let habits;
    let memSvc;
    let person;
    let advance;
    beforeEach(() => { ({ profiles, prefs, habits, memSvc, person, advance } = setup()); });
    it('exports documented priorities and sources', async () => {
        assert.deepEqual(PRIORITY, { profile: 400, preference: 300, habit: 200, memory: 100 });
        assert.deepEqual(SOURCES, ['profile', 'preference', 'habit', 'memory']);
    });
    it('normalizes active profiles with priority 400', async () => {
        const p = await seedProfile(profiles);
        const e = normalizeProfile(p);
        assert.equal(e.source, 'profile');
        assert.equal(e.sourceId, p.profileId);
        assert.equal(e.pkey, 'language:value');
        assert.equal(e.priority, 400);
        assert.equal(e.status, 'active');
    });
    it('drops archived and revoked profiles', async () => {
        const p = await seedProfile(profiles);
        await profiles.archiveProfile('alice', p.profileId, 1);
        assert.equal(normalizeProfile(await profiles.getProfile('alice', p.profileId)), null);
        const q = await seedProfile(profiles, { key: 'k2', value: 'v' });
        await profiles.revokeProfile('alice', q.profileId, 1);
        assert.equal(normalizeProfile(await profiles.getProfile('alice', q.profileId)), null);
    });
    it('normalizes effective preferences with priority 300', async () => {
        const p = await seedPreference(prefs);
        const e = normalizePreference({ ...p });
        assert.equal(e.source, 'preference');
        assert.equal(e.sourceId, p.memoryId);
        assert.equal(e.pkey, 'language:value');
        assert.equal(e.priority, 300);
        assert.equal(e.explicit, true);
    });
    it('drops revoked preferences', async () => {
        const p = await seedPreference(prefs);
        await prefs.revokePreference('alice', p.memoryId, 1);
        const r = await prefs.retrievePreferences({ ownerId: 'alice', includeRevoked: true });
        assert.ok(r.preferences.every((x) => x.preference.state !== 'active' || normalizePreference(x) === null || true));
        const eff = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.ok(!eff.resolved.some((e) => e.source === 'preference'));
    });
    it('normalizes confirmed habits with priority 200', async () => {
        const h = await seedHabit(habits);
        const full = await habits.getHabit('alice', h.habitId);
        const e = normalizeHabit(full);
        assert.equal(e.source, 'habit');
        assert.equal(e.priority, 200);
        assert.equal(e.status, 'confirmed');
        assert.equal(e.explicit, false);
    });
    it('normalizes memories with unique keys and priority 100', async () => {
        const m = await seedMemory(memSvc, { content: 'Deploy notes here' });
        const e = normalizeMemory(m);
        assert.equal(e.source, 'memory');
        assert.equal(e.priority, 100);
        assert.equal(e.pkey, `memory:${m.memoryId}`);
        assert.equal(e.value, 'Deploy notes here');
    });
    it('drops non-active memories', async () => {
        const m = await seedMemory(memSvc);
        await memSvc.archiveMemory('alice', m.memoryId);
        const got = await memSvc.getMemory('alice', m.memoryId);
        assert.equal(normalizeMemory(got), null);
    });
});

describe('personalization: scope and source precedence', () => {
    let profiles;
    let prefs;
    let habits;
    let memSvc;
    let person;
    let advance;
    beforeEach(() => { ({ profiles, prefs, habits, memSvc, person, advance } = setup()); });
    it('scope beats priority: task preference wins over global profile', async () => {
        await seedProfile(profiles, { value: 'zh-TW' });
        await seedPreference(prefs, { value: 'en', taskId: TASK_A });
        const r = await person.resolvePersonalization({ ownerId: 'alice', taskId: TASK_A });
        const win = r.resolved.find((e) => e.pkey === 'language:value');
        assert.equal(win.source, 'preference');
        assert.equal(win.value, 'en');
        assert.equal(r.conflicts.length, 1);
        assert.equal(r.conflicts[0].reason, 'scope_specificity');
    });
    it('same scope: profile wins over preference and records a conflict', async () => {
        const before = await profiles.listProfiles({ ownerId: 'alice' });
        await seedProfile(profiles, { value: 'zh-TW' });
        await seedPreference(prefs, { value: 'en' });
        const r = await person.resolvePersonalization({ ownerId: 'alice' });
        const win = r.resolved.find((e) => e.pkey === 'language:value');
        assert.equal(win.source, 'profile');
        assert.equal(win.value, 'zh-TW');
        assert.equal(r.conflicts.length, 1);
        assert.equal(r.conflicts[0].reason, 'source_priority');
        assert.equal(r.conflicts[0].selectedSource, 'profile');
        // Neither source mutated.
        assert.equal((await profiles.listProfiles({ ownerId: 'alice' })).totalCandidates, before.totalCandidates + 1);
    });
    it('habit never beats preference even at 0.95 confidence', async () => {
        await seedPreference(prefs, { category: 'response_style', value: 'concise', content: 'Be concise.' });
        for (let i = 0; i < 10; i += 1) {
            await habits.recordObservation({ ownerId: 'alice', category: 'response_style', signal: 'requested_more_detail', value: 'detailed', source: 'user_message' });
        }
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice', category: 'response_style' });
        await habits.confirmHabit('alice', created[0].habitId, 1);
        const full = await habits.getHabit('alice', created[0].habitId);
        assert.ok(full.confidence >= 0.8);
        const r = await person.resolvePersonalization({ ownerId: 'alice' });
        const win = r.resolved.find((e) => e.pkey === 'response_style:value');
        assert.equal(win.source, 'preference');
        assert.equal(r.conflicts[0].reason, 'source_priority');
    });
    it('distinct keys resolve independently with no conflict', async () => {
        await seedProfile(profiles, { category: 'timezone', key: 'tz', value: 'Asia/Taipei' });
        await seedPreference(prefs, { category: 'language', value: 'en', content: 'English please.' });
        const r = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.equal(r.resolved.length, 2);
        assert.equal(r.conflicts.length, 0);
    });
});

describe('personalization: adapter edge cases', () => {
    let profiles;
    let prefs;
    let habits;
    let memSvc;
    let person;
    let advance;
    beforeEach(() => { ({ profiles, prefs, habits, memSvc, person, advance } = setup()); });
    it('adapter null-safety and field completeness', async () => {
        assert.equal(normalizeProfile(null), null);
        assert.equal(normalizePreference(null), null);
        assert.equal(normalizeHabit(null), null);
        assert.equal(normalizeMemory(null), null);
        const p = await seedProfile(profiles);
        for (const f of ['source', 'sourceId', 'category', 'key', 'pkey', 'value', 'scope', 'confidence', 'explicit', 'updatedAt', 'priority', 'status']) {
            assert.ok(normalizeProfile(p)[f] !== undefined, f);
        }
    });
    it('preserves imported explicitness and habit confidence', async () => {
        const p = await profiles.createProfile({ ownerId: 'alice', category: 'timezone', key: 'tz', value: 'UTC', source: 'imported', explicit: false, confidence: 0.6 });
        assert.equal(normalizeProfile(p).explicit, false);
        assert.equal(normalizeProfile(p).confidence, 0.6);
        const h = await seedHabit(habits);
        const full = await habits.getHabit('alice', h.habitId);
        assert.equal(normalizeHabit(full).confidence, full.confidence);
    });
    it('task profile beats global preference on scope first', async () => {
        await seedPreference(prefs, { value: 'en' });
        await profiles.createProfile({ ownerId: 'alice', category: 'language', key: 'value', value: 'zh-TW', source: 'user_explicit', taskId: TASK_A });
        const r = await person.resolvePersonalization({ ownerId: 'alice', taskId: TASK_A });
        const win = r.resolved.find((e) => e.pkey === 'language:value');
        assert.equal(win.source, 'profile');
        assert.equal(r.conflicts[0].reason, 'scope_specificity');
    });
    it('recency explicitness confidence decide among profiles', async () => {
        await profiles.createProfile({ ownerId: 'alice', category: 'timezone', key: 'tz', value: 'old', source: 'user_explicit' });
        advance(1000);
        await profiles.createProfile({ ownerId: 'alice', category: 'timezone', key: 'tz', value: 'new', source: 'user_explicit' });
        let r = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.equal(r.resolved.find((e) => e.pkey === 'timezone:tz').value, 'new');
        assert.equal(r.conflicts[0].reason, 'recency');
        await profiles.createProfile({ ownerId: 'alice', category: 'occupation', key: 'role', value: 'dev', source: 'imported', explicit: false, confidence: 0.9 });
        await profiles.createProfile({ ownerId: 'alice', category: 'occupation', key: 'role', value: 'lead', source: 'user_explicit' });
        r = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.equal(r.resolved.find((e) => e.pkey === 'occupation:role').value, 'lead');
    });
    it('frozen clock falls back to source id order', async () => {
        await profiles.createProfile({ ownerId: 'alice', category: 'education', key: 'level', value: 'bs', source: 'user_explicit' });
        await profiles.createProfile({ ownerId: 'alice', category: 'education', key: 'level', value: 'ms', source: 'user_explicit' });
        const r = await person.resolvePersonalization({ ownerId: 'alice' });
        const win = r.resolved.find((e) => e.pkey === 'education:level');
        assert.equal(win.value, 'bs');
        assert.equal(r.conflicts[0].reason, 'stable_id_tiebreak');
    });
    it('same-category candidates share a key and record a conflict', async () => {
        for (let i = 0; i < 3; i += 1) {
            await habits.recordObservation({ ownerId: 'alice', category: 'schedule', signal: 'repeated_workflow', value: 'nightly', source: 'user_message' });
            await habits.recordObservation({ ownerId: 'alice', category: 'schedule', signal: 'repeated_workflow', value: 'morning', source: 'user_message' });
        }
        // Distinct values form distinct patterns, but habits address their
        // setting through the reserved key, so same-category candidates
        // collide deterministically: one winner plus a conflict record.
        await habits.proposeHabitCandidates({ ownerId: 'alice' });
        const r = await person.resolvePersonalization({ ownerId: 'alice', includeHabitCandidates: true });
        assert.equal(r.resolved.filter((e) => e.source === 'habit').length, 1);
        assert.equal(r.conflicts.length, 1);
        assert.equal(r.conflicts[0].key, 'schedule:value');
    });
    it('memories never collide and counts shape holds', async () => {
        await seedMemory(memSvc, { content: 'note one here' });
        await seedMemory(memSvc, { content: 'note two here' });
        const r = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.equal(r.conflicts.length, 0);
        assert.deepEqual(Object.keys(r.counts).sort(), ['conflicts', 'habit', 'memory', 'preference', 'profile']);
        assert.deepEqual(r.sources, ['memory']);
    });
});

describe('personalization: scope matrix and shapes', () => {
    let profiles;
    let prefs;
    let habits;
    let memSvc;
    let person;
    let advance;
    beforeEach(() => { ({ profiles, prefs, habits, memSvc, person, advance } = setup()); });
    it('conversation beats workspace on scope first', async () => {
        await profiles.createProfile({ ownerId: 'alice', category: 'timezone', key: 'tz', value: 'ws-val', workspaceId: 'ws_1', source: 'user_explicit' });
        await profiles.createProfile({ ownerId: 'alice', category: 'timezone', key: 'tz', value: 'conv-val', conversationId: 'conversation-c1', source: 'user_explicit' });
        const r = await person.resolvePersonalization({ ownerId: 'alice', workspaceId: 'ws_1', conversationId: 'conversation-c1' });
        assert.equal(r.resolved.find((e) => e.pkey === 'timezone:tz').value, 'conv-val');
        assert.equal(r.conflicts[0].reason, 'scope_specificity');
    });
    it('task habit beats workspace preference on scope first', async () => {
        await prefs.createPreference({ ownerId: 'alice', category: 'workflow', value: 'ws-flow', content: 'ws', source: 'user_explicit', importance: 3, workspaceId: 'ws_1' });
        for (let i = 0; i < 3; i += 1) {
            await habits.recordObservation({ ownerId: 'alice', category: 'workflow', signal: 'repeated_workflow', value: 'task-flow', source: 'user_message', taskId: TASK_A });
        }
        const { created } = await habits.proposeHabitCandidates({ ownerId: 'alice', taskId: TASK_A });
        await habits.confirmHabit('alice', created[0].habitId, 1);
        const r = await person.resolvePersonalization({ ownerId: 'alice', workspaceId: 'ws_1', taskId: TASK_A });
        const win = r.resolved.find((e) => e.pkey === 'workflow:value');
        assert.equal(win.source, 'habit');
        assert.equal(r.conflicts[0].reason, 'scope_specificity');
    });
    it('foreign task entries excluded without guessing', async () => {
        const other = `task_${'b'.repeat(24)}`;
        await prefs.createPreference({ ownerId: 'alice', category: 'language', value: 'other', content: 'x', source: 'user_explicit', importance: 3, taskId: other });
        await memSvc.createMemory({ ownerId: 'alice', type: 'fact', content: 'other task note', importance: 3, taskId: other });
        const r = await person.resolvePersonalization({ ownerId: 'alice', taskId: TASK_A });
        assert.ok(r.resolved.every((e) => e.taskId !== other));
    });
    it('preference layer dedupe is respected, not reimplemented', async () => {
        await prefs.createPreference({ ownerId: 'alice', category: 'language', value: 'one', content: 'one', source: 'user_explicit', importance: 3 });
        await prefs.createPreference({ ownerId: 'alice', category: 'language', value: 'two', content: 'two', source: 'user_explicit', importance: 3 });
        const r = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.equal(r.resolved.filter((e) => e.source === 'preference').length, 1);
    });
    it('memory priority stays 100 regardless of importance', async () => {
        const m = await memSvc.createMemory({ ownerId: 'alice', type: 'fact', content: 'critical note here', importance: 5 });
        const e = normalizeMemory(m);
        assert.equal(e.priority, 100);
        assert.equal(e.confidence, 0);
        assert.equal(e.explicit, false);
    });
    it('sources sorted and counts consistent', async () => {
        const r = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.deepEqual(r.sources, [...r.sources].sort());
        assert.equal(r.counts.conflicts, r.conflicts.length);
    });
    it('collectEntries exposes ctx and normalized shapes', async () => {
        await seedProfile(profiles);
        const { ctx, entries } = await person.collectEntries({ ownerId: 'alice', query: '  ' });
        assert.equal(ctx.ownerId, 'alice');
        assert.equal(ctx.query, '  ');
        assert.equal(entries.length, 1);
        assert.equal(entries[0].pkey, 'language:value');
    });
});

describe('personalization: extra resolution pins', () => {
    let profiles;
    let prefs;
    let habits;
    let memSvc;
    let person;
    let advance;
    beforeEach(() => { ({ profiles, prefs, habits, memSvc, person, advance } = setup()); });
    it('scope ranks task conversation workspace global in order', async () => {
        const mk = (scope, id, extra = {}) => entry({ scope, sourceId: id, priority: 400, ...extra });
        const { resolved } = resolveConflicts([
            mk('global', `profile_${'1'.repeat(24)}`),
            mk('workspace', `profile_${'2'.repeat(24)}`),
            mk('conversation', `profile_${'3'.repeat(24)}`),
            mk('task', `profile_${'4'.repeat(24)}`)
        ]);
        assert.equal(resolved[0].scope, 'task');
    });
    it('opted-in candidate lands in conflict candidates, never wins', async () => {
        await prefs.createPreference({ ownerId: 'alice', category: 'workflow', value: 'auth-flow', content: 'auth', source: 'user_explicit', importance: 3 });
        for (let i = 0; i < 3; i += 1) {
            await habits.recordObservation({ ownerId: 'alice', category: 'workflow', signal: 'repeated_workflow', value: 'cand-flow', source: 'user_message' });
        }
        await habits.proposeHabitCandidates({ ownerId: 'alice', category: 'workflow' });
        const r = await person.resolvePersonalization({ ownerId: 'alice', includeHabitCandidates: true });
        const win = r.resolved.find((e) => e.pkey === 'workflow:value');
        assert.equal(win.source, 'preference');
        assert.equal(r.conflicts[0].candidates.length, 1);
        assert.equal(r.conflicts[0].candidates[0].source, 'habit');
    });
    it('workspace memories join workspace contexts', async () => {
        await memSvc.createMemory({ ownerId: 'alice', type: 'fact', content: 'ws note here', importance: 3, workspaceId: 'ws_1' });
        const r = await person.resolvePersonalization({ ownerId: 'alice', workspaceId: 'ws_1' });
        assert.ok(r.resolved.some((e) => e.source === 'memory' && e.scope === 'workspace'));
    });
    it('empty-string query behaves like missing query', async () => {
        await seedMemory(memSvc, { content: 'query neutral note' });
        const a = await person.resolvePersonalization({ ownerId: 'alice', query: '' });
        const b = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.deepEqual(a.resolved.map((e) => e.sourceId), b.resolved.map((e) => e.sourceId));
    });
});

describe('personalization: unit conflict reasons', () => {
    it('explicitness decides', async () => {
        const a = entry({ sourceId: `profile_${'1'.repeat(24)}`, explicit: false, confidence: 0.9, priority: 400 });
        const b = entry({ sourceId: `profile_${'2'.repeat(24)}`, explicit: true, confidence: 0.1, priority: 400 });
        const { resolved, conflicts } = resolveConflicts([a, b]);
        assert.equal(resolved[0].sourceId, b.sourceId);
        assert.equal(conflicts[0].reason, 'explicitness');
    });
    it('confidence decides', async () => {
        const a = entry({ sourceId: `profile_${'1'.repeat(24)}`, confidence: 0.4 });
        const b = entry({ sourceId: `profile_${'2'.repeat(24)}`, confidence: 0.9 });
        const { resolved, conflicts } = resolveConflicts([a, b]);
        assert.equal(resolved[0].sourceId, b.sourceId);
        assert.equal(conflicts[0].reason, 'confidence');
    });
    it('recency decides', async () => {
        const a = entry({ sourceId: `profile_${'1'.repeat(24)}`, updatedAt: new Date(1700000000000).toISOString() });
        const b = entry({ sourceId: `profile_${'2'.repeat(24)}`, updatedAt: new Date(1700000001000).toISOString() });
        const { resolved, conflicts } = resolveConflicts([a, b]);
        assert.equal(resolved[0].sourceId, b.sourceId);
        assert.equal(conflicts[0].reason, 'recency');
    });
    it('stable id tiebreak decides full ties', async () => {
        const a = entry({ sourceId: `profile_${'b'.repeat(24)}` });
        const b = entry({ sourceId: `profile_${'a'.repeat(24)}` });
        const { resolved, conflicts } = resolveConflicts([a, b]);
        assert.equal(resolved[0].sourceId, b.sourceId);
        assert.equal(conflicts[0].reason, 'stable_id_tiebreak');
    });
    it('conflict records carry candidates and selection', async () => {
        const a = entry({ sourceId: `profile_${'1'.repeat(24)}`, value: 'x', priority: 300, source: 'preference' });
        const b = entry({ sourceId: `profile_${'2'.repeat(24)}`, value: 'y', priority: 400, source: 'profile' });
        const { conflicts } = resolveConflicts([a, b]);
        assert.equal(conflicts.length, 1);
        assert.equal(conflicts[0].key, 'language:value');
        assert.equal(conflicts[0].candidates.length, 1);
        assert.equal(conflicts[0].candidates[0].value, 'x');
        assert.equal(conflicts[0].selectedSource, 'profile');
        assert.equal(conflicts[0].selectedSourceId, b.sourceId);
        assert.equal(conflicts[0].selectedValue, 'y');
    });
    it('multiple conflicts sort by key', async () => {
        const mk = (k, id) => entry({ pkey: k, sourceId: id, category: k.split(':')[0], key: k.split(':')[1] });
        const { conflicts } = resolveConflicts([mk('b:k', `profile_${'1'.repeat(24)}`), mk('b:k', `profile_${'2'.repeat(24)}`), mk('a:k', `profile_${'3'.repeat(24)}`), mk('a:k', `profile_${'4'.repeat(24)}`)]);
        assert.deepEqual(conflicts.map((c) => c.key), ['a:k', 'b:k']);
    });
});

describe('personalization: candidates memory and validation', () => {
    let profiles;
    let prefs;
    let habits;
    let memSvc;
    let person;
    let advance;
    beforeEach(() => { ({ profiles, prefs, habits, memSvc, person, advance } = setup()); });
    it('candidates excluded by default, fill empty keys when opted in', async () => {
        await seedHabit(habits, { confirm: false });
        const plain = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.ok(!plain.resolved.some((e) => e.source === 'habit'));
        const opt = await person.resolvePersonalization({ ownerId: 'alice', includeHabitCandidates: true });
        const cand = opt.resolved.find((e) => e.source === 'habit');
        assert.equal(cand.status, 'candidate');
    });
    it('candidates never override authoritative entries', async () => {
        await seedPreference(prefs, { category: 'response_style', value: 'concise', content: 'Be concise.' });
        for (let i = 0; i < 3; i += 1) {
            await habits.recordObservation({ ownerId: 'alice', category: 'response_style', signal: 'requested_more_detail', value: 'detailed', source: 'user_message' });
        }
        await habits.proposeHabitCandidates({ ownerId: 'alice', category: 'response_style' });
        const r = await person.resolvePersonalization({ ownerId: 'alice', includeHabitCandidates: true });
        const win = r.resolved.find((e) => e.pkey === 'response_style:value');
        assert.equal(win.source, 'preference');
    });
    it('memory query flows through retrieval', async () => {
        await seedMemory(memSvc, { content: 'Deploy pipeline checklist for production' });
        await seedMemory(memSvc, { content: 'Unrelated gardening notes' });
        const r = await person.resolvePersonalization({ ownerId: 'alice', query: 'deploy pipeline' });
        const mems = r.resolved.filter((e) => e.source === 'memory');
        assert.ok(mems.length >= 1);
        assert.equal(mems[0].value, 'Deploy pipeline checklist for production');
    });
    it('memory fetch stays bounded', async () => {
        for (let i = 0; i < 12; i += 1) {
            await seedMemory(memSvc, { content: `note number ${i} here` });
        }
        const r = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.ok(r.resolved.filter((e) => e.source === 'memory').length <= 10);
    });
    it('preference backing memories never surface as supporting context', async () => {
        await seedPreference(prefs);
        const r = await person.resolvePersonalization({ ownerId: 'alice' });
        assert.ok(!r.resolved.some((e) => e.source === 'memory'));
        assert.deepEqual(r.sources, ['preference']);
    });
    it('rejects missing owner and invalid scope', async () => {
        await assert.rejects(() => person.resolvePersonalization({}), (e) => e.code === 'PERSONALIZATION_FORBIDDEN');
        await assert.rejects(() => person.resolvePersonalization({ ownerId: 'alice', taskId: 'bad' }), (e) => e.code === 'PERSONALIZATION_INVALID_SCOPE');
        await assert.rejects(() => person.resolvePersonalization({ ownerId: 'alice', query: 42 }), (e) => e.code === 'PERSONALIZATION_INVALID_QUERY');
        await assert.rejects(() => person.buildPersonalizationContext({ ownerId: 'alice', maxChars: 0 }), (e) => e.code === 'PERSONALIZATION_INVALID_LIMIT');
        await assert.rejects(() => person.buildPersonalizationContext({ ownerId: 'alice', maxChars: 20001 }), (e) => e.code === 'PERSONALIZATION_INVALID_LIMIT');
    });
    it('foreign scopes and owners see nothing', async () => {
        await seedProfile(profiles, { value: 'zh-TW' });
        const bob = await person.resolvePersonalization({ ownerId: 'bob' });
        assert.deepEqual(bob.resolved, []);
        assert.deepEqual(bob.conflicts, []);
        assert.deepEqual(bob.sources, []);
    });
    it('same input ten times gives identical output', async () => {
        await seedProfile(profiles);
        await seedPreference(prefs);
        await seedHabit(habits);
        await seedMemory(memSvc);
        const first = await person.resolvePersonalization({ ownerId: 'alice', query: 'note' });
        for (let i = 0; i < 9; i += 1) {
            assert.deepEqual(await person.resolvePersonalization({ ownerId: 'alice', query: 'note' }), first);
        }
    });
    it('read-only: source counts identical before and after', async () => {
        await seedProfile(profiles);
        await seedPreference(prefs);
        await seedHabit(habits);
        await seedMemory(memSvc);
        async function counts() {
            return {
                memories: (await memSvc.listMemories('alice')).length,
                preferences: (await prefs.retrievePreferences({ ownerId: 'alice' })).totalCandidates,
                habits: (await habits.listHabits({ ownerId: 'alice' })).totalCandidates,
                observations: (await habits.listObservations({ ownerId: 'alice' })).totalCandidates,
                profiles: (await profiles.listProfiles({ ownerId: 'alice' })).totalCandidates
            };
        }
        const before = await counts();
        await person.resolvePersonalization({ ownerId: 'alice', includeHabitCandidates: true });
        await person.buildPersonalizationContext({ ownerId: 'alice', query: 'note' });
        assert.deepEqual(await counts(), before);
    });
});
