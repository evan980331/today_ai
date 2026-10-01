// P4-12 Personal Profile — service tests. Deterministic ids + fake clock,
// process-local store. No sleeps, no network, no LLM, no inference.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { ProfileService, ProfileStore, CATEGORIES } = require('../src/services/profileService');

const TASK_A = `task_${'a'.repeat(24)}`;

function setup() {
    let seq = 0;
    let now = 1700000000000;
    const svc = new ProfileService({
        store: new ProfileStore(),
        now: () => now,
        idGen: () => `profile_${(++seq).toString(16).padStart(24, '0')}`
    });
    return { svc, advance: (ms) => { now += ms; } };
}

function base(over = {}) {
    return {
        ownerId: 'alice', category: 'language', key: 'primary_language',
        value: 'zh-TW', source: 'user_explicit', ...over
    };
}

describe('profile: creation', () => {
    let svc;
    let advance;
    beforeEach(() => { ({ svc, advance } = setup()); });
    it('creates an explicit profile with defaults', async () => {
        const p = await svc.createProfile(base());
        assert.match(p.profileId, /^profile_[0-9a-f]{24}$/);
        assert.equal(p.ownerId, 'alice');
        assert.equal(p.scope, 'global');
        assert.equal(p.state, 'active');
        assert.equal(p.explicit, true);
        assert.equal(p.confidence, 1);
        assert.equal(p.version, 1);
        assert.ok(p.createdAt);
    });
    it('creates confirmed and imported profiles', async () => {
        const c = await svc.createProfile(base({ source: 'user_confirmed', key: 'k1', value: 'v' }));
        assert.equal(c.preference, undefined);
        assert.equal(c.explicit, true);
        const i = await svc.createProfile(base({ source: 'imported', key: 'k2', value: 'v', explicit: false, confidence: 0.6 }));
        assert.equal(i.explicit, false);
        assert.equal(i.confidence, 0.6);
    });
    it('supports all documented categories and scopes', async () => {
        assert.ok(CATEGORIES.length >= 9);
        for (const category of CATEGORIES) {
            const p = await svc.createProfile(base({ category, key: `k_${category}` }));
            assert.equal(p.category, category);
        }
        assert.equal((await svc.createProfile(base({ key: 'w', workspaceId: 'ws_1' }))).scope, 'workspace');
        assert.equal((await svc.createProfile(base({ key: 'c', conversationId: 'conversation-c1' }))).scope, 'conversation');
        assert.equal((await svc.createProfile(base({ key: 't', taskId: TASK_A }))).scope, 'task');
    });
    it('rejects unknown categories', async () => {
        await assert.rejects(() => svc.createProfile(base({ category: 'hobby' })), (e) => e.code === 'PROFILE_INVALID_CATEGORY');
        await assert.rejects(() => svc.createProfile(base({ category: '' })), (e) => e.code === 'PROFILE_INVALID_CATEGORY');
    });
    it('rejects sensitive and inferred categories', async () => {
        for (const category of ['personality', 'psychology', 'mental_health', 'political', 'religion', 'sexual_orientation', 'race', 'ethnicity', 'criminal_history', 'health', 'medical', 'inferred_traits']) {
            await assert.rejects(() => svc.createProfile(base({ category })), (e) => e.code === 'PROFILE_FORBIDDEN_CATEGORY');
        }
    });
    it('rejects inferred and automatic sources', async () => {
        for (const source of ['model_inference', 'automatic', 'inferred', 'personality_inference', 'psychological_inference', 'guessed']) {
            await assert.rejects(() => svc.createProfile(base({ source })), (e) => e.code === 'PROFILE_INVALID_SOURCE');
        }
    });
    it('rejects invalid confidence and explicit flags', async () => {
        await assert.rejects(() => svc.createProfile(base({ source: 'imported', confidence: 1.5 })), (e) => e.code === 'PROFILE_INVALID_CONFIDENCE');
        await assert.rejects(() => svc.createProfile(base({ source: 'imported', confidence: -0.1 })), (e) => e.code === 'PROFILE_INVALID_CONFIDENCE');
        await assert.rejects(() => svc.createProfile(base({ source: 'imported' })), (e) => e.code === 'PROFILE_INVALID_CONFIDENCE');
        await assert.rejects(() => svc.createProfile(base({ explicit: false })), (e) => e.code === 'PROFILE_INVALID_EXPLICIT');
        await assert.rejects(() => svc.createProfile(base({ source: 'imported', confidence: 0.5, explicit: 'yes' })), (e) => e.code === 'PROFILE_INVALID_EXPLICIT');
    });
    it('rejects invalid keys', async () => {
        for (const key of ['', 'Has-Caps', 'has space', 'a'.repeat(65), '9starts_digit']) {
            await assert.rejects(() => svc.createProfile(base({ key })), (e) => e.code === 'PROFILE_INVALID_KEY');
        }
        // Bare identifier words are not credential shapes (narrow detection);
        // real credential assignments cannot fit the key charset anyway.
        const ok = await svc.createProfile(base({ key: 'db_password' }));
        assert.equal(ok.key, 'db_password');
    });
});

describe('profile: value validation', () => {
    let svc;
    let advance;
    beforeEach(() => { ({ svc, advance } = setup()); });
    it('accepts boolean number short-string array and object values', async () => {
        assert.equal((await svc.createProfile(base({ key: 'b', value: true }))).value, true);
        assert.equal((await svc.createProfile(base({ key: 'n', value: 42 }))).value, 42);
        assert.equal((await svc.createProfile(base({ key: 's', value: 'hello' }))).value, 'hello');
        assert.deepEqual((await svc.createProfile(base({ key: 'a', value: ['a', 'b'] }))).value, ['a', 'b']);
        assert.deepEqual((await svc.createProfile(base({ key: 'o', value: { a: 1 } }))).value, { a: 1 });
    });
    it('rejects unstructured and oversized values', async () => {
        await assert.rejects(() => svc.createProfile(base({ value: '' })), (e) => e.code === 'PROFILE_INVALID_VALUE');
        await assert.rejects(() => svc.createProfile(base({ value: 'x'.repeat(201) })), (e) => e.code === 'PROFILE_INVALID_VALUE');
        await assert.rejects(() => svc.createProfile(base({ value: NaN })), (e) => e.code === 'PROFILE_INVALID_VALUE');
        await assert.rejects(() => svc.createProfile(base({ value: [] })), (e) => e.code === 'PROFILE_INVALID_VALUE');
        await assert.rejects(() => svc.createProfile(base({ value: Array(21).fill('x') })), (e) => e.code === 'PROFILE_INVALID_VALUE');
        await assert.rejects(() => svc.createProfile(base({ value: ['ok', 'x'.repeat(101)] })), (e) => e.code === 'PROFILE_INVALID_VALUE');
        await assert.rejects(() => svc.createProfile(base({ value: { blob: 'x'.repeat(3000) } })), (e) => e.code === 'PROFILE_INVALID_VALUE');
        await assert.rejects(() => svc.createProfile(base({ value: null })), (e) => e.code === 'PROFILE_INVALID_VALUE');
    });
    it('rejects credential-shaped and executable-looking values', async () => {
        await assert.rejects(() => svc.createProfile(base({ value: 'password= hunter2hunter' })), (e) => e.code === 'PROFILE_SECRET_CONTENT');
        await assert.rejects(() => svc.createProfile(base({ value: 'api_key: sk-abcdefgh12345678' })), (e) => e.code === 'PROFILE_SECRET_CONTENT');
        await assert.rejects(() => svc.createProfile(base({ value: 'has\0null' })), (e) => e.code === 'PROFILE_INVALID_VALUE');
        await assert.rejects(() => svc.createProfile(base({ value: ['ok', 'token: ghp_abcdefgh12345678'] })), (e) => e.code === 'PROFILE_SECRET_CONTENT');
    });
    it('rejects prototype pollution structures', async () => {
        const evil = JSON.parse('{"__proto__":{"x":1}}');
        await assert.rejects(() => svc.createProfile(base({ value: evil })), (e) => e.code === 'PROFILE_INVALID_VALUE');
        const fn = { a: 1 };
        fn.b = () => 1;
        await assert.rejects(() => svc.createProfile(base({ value: fn })), (e) => e.code === 'PROFILE_INVALID_VALUE');
    });
    it('rejects oversized metadata', async () => {
        await assert.rejects(() => svc.createProfile(base({ metadata: { blob: 'z'.repeat(3000) } })), (e) => e.code === 'MEMORY_INVALID_METADATA');
        await assert.rejects(() => svc.createProfile(base({ metadata: [] })), (e) => e.code === 'MEMORY_INVALID_METADATA');
        const ok = await svc.createProfile(base({ metadata: { note: 'imported from settings' } }));
        assert.deepEqual(ok.metadata, { note: 'imported from settings' });
    });
});

describe('profile: scope and isolation', () => {
    let svc;
    let advance;
    beforeEach(() => { ({ svc, advance } = setup()); });
    it('isolates owners on get and list', async () => {
        const p = await svc.createProfile(base());
        await assert.rejects(() => svc.getProfile('bob', p.profileId), (e) => e.code === 'PROFILE_NOT_FOUND');
        assert.equal((await svc.listProfiles({ ownerId: 'bob' })).returnedCount, 0);
        await assert.rejects(() => svc.getProfile('alice', `profile_${'f'.repeat(24)}`), (e) => e.code === 'PROFILE_NOT_FOUND');
        await assert.rejects(() => svc.getProfile('alice', 'nope'), (e) => e.code === 'PROFILE_NOT_FOUND');
    });
    it('degrades task scope when the relation is unverifiable', async () => {
        const s2 = setup();
        s2.svc.taskLookup = async () => ({ taskId: TASK_A, ownerId: 'alice', workspaceId: 'ws_other' });
        await s2.svc.createProfile(base({ taskId: TASK_A }));
        const r = await s2.svc.listProfiles({ ownerId: 'alice', workspaceId: 'ws_1', taskId: TASK_A });
        assert.equal(r.returnedCount, 0);
    });
    it('rejects malformed scope ids', async () => {
        await assert.rejects(() => svc.createProfile(base({ taskId: 'bad' })), (e) => e.code === 'MEMORY_SCOPE_INVALID');
        await assert.rejects(() => svc.createProfile(base({ conversationId: 'bad id' })), (e) => e.code === 'MEMORY_SCOPE_INVALID');
        await assert.rejects(() => svc.createProfile(base({ ownerId: '' })), (e) => e.code === 'MEMORY_FORBIDDEN');
    });
});

describe('profile: lifecycle', () => {
    let svc;
    let advance;
    beforeEach(() => { ({ svc, advance } = setup()); });
    it('archives active profiles with CAS', async () => {
        const p = await svc.createProfile(base());
        const a = await svc.archiveProfile('alice', p.profileId, 1);
        assert.equal(a.state, 'archived');
        assert.equal(a.version, 2);
        assert.equal((await svc.listProfiles({ ownerId: 'alice' })).returnedCount, 0);
    });
    it('revokes active profiles with CAS', async () => {
        const p = await svc.createProfile(base());
        const r = await svc.revokeProfile('alice', p.profileId, 1);
        assert.equal(r.state, 'revoked');
        assert.equal((await svc.listProfiles({ ownerId: 'alice' })).returnedCount, 0);
    });
    it('restores from archived but never from revoked', async () => {
        const p = await svc.createProfile(base());
        await svc.archiveProfile('alice', p.profileId, 1);
        const back = await svc.restoreProfile('alice', p.profileId, 2);
        assert.equal(back.state, 'active');
        assert.equal(back.version, 3);
        const q = await svc.createProfile(base({ key: 'k2', value: 'v' }));
        await svc.revokeProfile('alice', q.profileId, 1);
        await assert.rejects(() => svc.restoreProfile('alice', q.profileId, 2), (e) => e.code === 'PROFILE_INVALID_STATE');
    });
    it('rejects transitions from wrong states', async () => {
        const p = await svc.createProfile(base());
        await svc.archiveProfile('alice', p.profileId, 1);
        await assert.rejects(() => svc.archiveProfile('alice', p.profileId, 2), (e) => e.code === 'PROFILE_INVALID_STATE');
        await assert.rejects(() => svc.revokeProfile('alice', p.profileId, 2), (e) => e.code === 'PROFILE_INVALID_STATE');
        // restore-from-archived is legal (covered elsewhere); revoked is terminal.
        const q = await svc.createProfile(base({ key: 'k2', value: 'v' }));
        await svc.revokeProfile('alice', q.profileId, 1);
        await assert.rejects(() => svc.archiveProfile('alice', q.profileId, 2), (e) => e.code === 'PROFILE_INVALID_STATE');
        await assert.rejects(() => svc.restoreProfile('alice', q.profileId, 2), (e) => e.code === 'PROFILE_INVALID_STATE');
    });
    it('state filter lists history explicitly', async () => {
        const p = await svc.createProfile(base());
        await svc.archiveProfile('alice', p.profileId, 1);
        const h = await svc.listProfiles({ ownerId: 'alice', state: ['archived'] });
        assert.equal(h.returnedCount, 1);
        await assert.rejects(() => svc.listProfiles({ ownerId: 'alice', state: ['ghost'] }), (e) => e.code === 'PROFILE_INVALID_STATE');
    });
    it('stale versions conflict before state checks', async () => {
        const p = await svc.createProfile(base());
        await assert.rejects(() => svc.archiveProfile('alice', p.profileId, 99), (e) => e.code === 'PROFILE_VERSION_CONFLICT');
        await assert.rejects(() => svc.archiveProfile('alice', p.profileId), (e) => e.code === 'PROFILE_VERSION_CONFLICT');
        await assert.rejects(() => svc.revokeProfile('alice', p.profileId, 99), (e) => e.code === 'PROFILE_VERSION_CONFLICT');
        await assert.rejects(() => svc.restoreProfile('alice', p.profileId, 99), (e) => e.code === 'PROFILE_VERSION_CONFLICT');
        assert.equal((await svc.getProfile('alice', p.profileId)).state, 'active');
    });
});

describe('profile: update and replacement', () => {
    let svc;
    let advance;
    beforeEach(() => { ({ svc, advance } = setup()); });
    it('updates value confidence and metadata with CAS', async () => {
        const p = await svc.createProfile(base());
        const u = await svc.updateProfile('alice', p.profileId, { value: 'en-US', confidence: 0.9, metadata: { note: 'x' } }, 1);
        assert.equal(u.value, 'en-US');
        assert.equal(u.confidence, 0.9);
        assert.equal(u.version, 2);
        await assert.rejects(() => svc.updateProfile('alice', p.profileId, { value: 'stale' }, 1), (e) => e.code === 'PROFILE_VERSION_CONFLICT');
    });
    it('rejects immutable fields and empty patches', async () => {
        const p = await svc.createProfile(base());
        for (const field of ['category', 'key', 'workspaceId', 'source', 'state', 'ownerId']) {
            await assert.rejects(() => svc.updateProfile('alice', p.profileId, { [field]: 'x' }, 1), (e) => e.code === 'PROFILE_IMMUTABLE_FIELD');
        }
        await assert.rejects(() => svc.updateProfile('alice', p.profileId, {}, 1), (e) => e.code === 'PROFILE_INVALID_VALUE');
        await assert.rejects(() => svc.updateProfile('alice', p.profileId, { confidence: 2 }, 1), (e) => e.code === 'PROFILE_INVALID_CONFIDENCE');
    });
    it('rejects updates on non-active profiles', async () => {
        const p = await svc.createProfile(base());
        await svc.archiveProfile('alice', p.profileId, 1);
        await assert.rejects(() => svc.updateProfile('alice', p.profileId, { value: 'x' }, 2), (e) => e.code === 'PROFILE_INVALID_STATE');
    });
    it('replaces identity with history link', async () => {
        const old = await svc.createProfile(base({ value: 'zh-TW' }));
        const { old: marked, new: created } = await svc.replaceProfile('alice', old.profileId, { value: 'en-US' }, 1);
        assert.equal(marked.state, 'archived');
        assert.equal(created.value, 'en-US');
        assert.equal(created.version, 1);
        assert.equal(created.metadata.replacedProfileId, old.profileId);
        assert.equal(created.metadata.method, 'explicit-replacement-v1');
        assert.notEqual(created.profileId, old.profileId);
        const eff = await svc.listProfiles({ ownerId: 'alice' });
        assert.equal(eff.profiles[0].value, 'en-US');
    });
    it('replacement validates and guards versions', async () => {
        const old = await svc.createProfile(base());
        await assert.rejects(() => svc.replaceProfile('alice', old.profileId, { value: 'x' }, 99), (e) => e.code === 'PROFILE_VERSION_CONFLICT');
        await assert.rejects(() => svc.replaceProfile('alice', old.profileId, { value: 'x' }), (e) => e.code === 'PROFILE_VERSION_CONFLICT');
        await assert.rejects(() => svc.replaceProfile('alice', old.profileId, { category: 'personality' }, 1), (e) => e.code === 'PROFILE_FORBIDDEN_CATEGORY');
        await assert.rejects(() => svc.replaceProfile('bob', old.profileId, { value: 'x' }, 1), (e) => e.code === 'PROFILE_NOT_FOUND');
    });
});

describe('profile: extended semantics', () => {
    let svc;
    let advance;
    beforeEach(() => { ({ svc, advance } = setup()); });
    it('workspace lists see global plus own scope only', async () => {
        await svc.createProfile(base({ key: 'g', value: 'gv' }));
        await svc.createProfile(base({ key: 'w1', value: 'v', workspaceId: 'ws_1' }));
        await svc.createProfile(base({ key: 'w2', value: 'v', workspaceId: 'ws_2' }));
        const a = await svc.listProfiles({ ownerId: 'alice', workspaceId: 'ws_1' });
        assert.deepEqual(a.profiles.map((p) => p.key).sort(), ['g', 'w1']);
        const b = await svc.listProfiles({ ownerId: 'alice', workspaceId: 'ws_2' });
        assert.deepEqual(b.profiles.map((p) => p.key).sort(), ['g', 'w2']);
    });
    it('accepts falsy primitives and trims strings', async () => {
        assert.equal((await svc.createProfile(base({ key: 'b', value: false }))).value, false);
        assert.equal((await svc.createProfile(base({ key: 'n', value: 0 }))).value, 0);
        assert.equal((await svc.createProfile(base({ key: 's', value: '  padded  ' }))).value, 'padded');
        assert.deepEqual((await svc.createProfile(base({ key: 'a', value: [' x ', 'y'] }))).value, ['x', 'y']);
    });
    it('scans nested object values for secrets', async () => {
        await assert.rejects(() => svc.createProfile(base({ value: { note: 'ok', deep: { k: 'password= abcdefgh' } } })), (e) => e.code === 'PROFILE_SECRET_CONTENT');
    });
    it('updates confidence and metadata independently', async () => {
        const p = await svc.createProfile(base({ source: 'imported', confidence: 0.5, explicit: false }));
        const u = await svc.updateProfile('alice', p.profileId, { confidence: 0.8 }, 1);
        assert.equal(u.confidence, 0.8);
        assert.equal(u.explicit, false);
        const m = await svc.updateProfile('alice', p.profileId, { metadata: { origin: 'settings' } }, 2);
        assert.deepEqual(m.metadata, { origin: 'settings' });
    });
    it('replace preserves source and merges metadata link', async () => {
        const old = await svc.createProfile(base({ source: 'imported', confidence: 0.4, explicit: false, metadata: { origin: 'csv' } }));
        const { new: created } = await svc.replaceProfile('alice', old.profileId, { value: 'en-US' }, 1);
        assert.equal(created.source, 'imported');
        assert.equal(created.explicit, false);
        assert.equal(created.metadata.origin, 'csv');
        assert.ok(created.metadata.replacedProfileId);
    });
    it('lists multiple states and reads archived history', async () => {
        const p = await svc.createProfile(base());
        await svc.archiveProfile('alice', p.profileId, 1);
        const both = await svc.listProfiles({ ownerId: 'alice', state: ['active', 'archived'] });
        assert.equal(both.returnedCount, 1);
        assert.equal((await svc.getProfile('alice', p.profileId)).state, 'archived');
    });
});

describe('profile: boundary values', () => {
    let svc;
    let advance;
    beforeEach(() => { ({ svc, advance } = setup()); });
    it('accepts confidence 0 and 1 for imported', async () => {
        assert.equal((await svc.createProfile(base({ source: 'imported', confidence: 0, explicit: false }))).confidence, 0);
        assert.equal((await svc.createProfile(base({ key: 'k2', value: 'v', source: 'imported', confidence: 1, explicit: false }))).confidence, 1);
    });
    it('preserves metadata across value updates', async () => {
        const p = await svc.createProfile(base({ metadata: { origin: 'form' } }));
        const u = await svc.updateProfile('alice', p.profileId, { value: 'en-US' }, 1);
        assert.deepEqual(u.metadata, { origin: 'form' });
    });
    it('replace supports key and category identity change', async () => {
        const old = await svc.createProfile(base());
        const { new: created } = await svc.replaceProfile('alice', old.profileId, { category: 'timezone', key: 'tz', value: 'UTC' }, 1);
        assert.equal(created.category, 'timezone');
        assert.equal(created.key, 'tz');
        assert.equal((await svc.listProfiles({ ownerId: 'alice', category: 'timezone' })).returnedCount, 1);
    });
    it('restore bumps version and updates timestamp', async () => {
        const p = await svc.createProfile(base());
        advance(5000);
        await svc.archiveProfile('alice', p.profileId, 1);
        advance(5000);
        const back = await svc.restoreProfile('alice', p.profileId, 2);
        assert.equal(back.version, 3);
        assert.ok(Date.parse(back.updatedAt) > Date.parse(p.createdAt));
    });
    it('default limit truncates large catalogs', async () => {
        for (let i = 0; i < 21; i += 1) {
            await svc.createProfile(base({ key: `k${i}`, value: 'v' }));
        }
        const r = await svc.listProfiles({ ownerId: 'alice' });
        assert.equal(r.returnedCount, 20);
        assert.equal(r.truncated, true);
        assert.equal(r.totalCandidates, 21);
    });
});

describe('profile: misc guards', () => {
    let svc;
    let advance;
    beforeEach(() => { ({ svc, advance } = setup()); });
    it('rejects cross-owner lifecycle mutations', async () => {
        const p = await svc.createProfile(base());
        await assert.rejects(() => svc.archiveProfile('bob', p.profileId, 1), (e) => e.code === 'PROFILE_NOT_FOUND');
        await assert.rejects(() => svc.updateProfile('bob', p.profileId, { value: 'x' }, 1), (e) => e.code === 'PROFILE_NOT_FOUND');
    });
    it('rejects malformed profile ids on mutations', async () => {
        await assert.rejects(() => svc.updateProfile('alice', 'bad-id', { value: 'x' }, 1), (e) => e.code === 'PROFILE_NOT_FOUND');
        await assert.rejects(() => svc.archiveProfile('alice', 'bad-id', 1), (e) => e.code === 'PROFILE_NOT_FOUND');
    });
});

describe('profile: retrieval ordering', () => {
    let svc;
    let advance;
    beforeEach(() => { ({ svc, advance } = setup()); });
    it('orders by scope then recency then id deterministically', async () => {
        await svc.createProfile(base({ key: 'g', value: 'gv' }));
        await svc.createProfile(base({ key: 'w', value: 'wv', workspaceId: 'ws_1' }));
        const r = await svc.listProfiles({ ownerId: 'alice', workspaceId: 'ws_1' });
        assert.deepEqual(r.profiles.map((p) => p.scope), ['workspace', 'global']);
        const a = await svc.listProfiles({ ownerId: 'alice' });
        const b = await svc.listProfiles({ ownerId: 'alice' });
        assert.deepEqual(a.profiles.map((p) => p.profileId), b.profiles.map((p) => p.profileId));
    });
    it('filters by category key and honors limits', async () => {
        await svc.createProfile(base({ category: 'timezone', key: 'tz', value: 'Asia/Taipei' }));
        await svc.createProfile(base({ category: 'timezone', key: 'tz2', value: 'UTC' }));
        assert.equal((await svc.listProfiles({ ownerId: 'alice', category: 'timezone' })).returnedCount, 2);
        assert.equal((await svc.listProfiles({ ownerId: 'alice', key: 'tz' })).returnedCount, 1);
        const l = await svc.listProfiles({ ownerId: 'alice', limit: 1 });
        assert.equal(l.returnedCount, 1);
        assert.equal(l.truncated, true);
        await assert.rejects(() => svc.listProfiles({ ownerId: 'alice', limit: 0 }), (e) => e.code === 'MEMORY_LIMIT_INVALID');
    });
});
