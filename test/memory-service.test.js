// P4-7 Persistent Memory Layer — service tests. Deterministic: injected
// idGen + fake clock, process-local MemoryMemoryStore, no sleeps, no network.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MemoryService, MemoryMemoryStore } = require('../src/services/memoryService');

function makeService(overrides = {}) {
    let n = 0;
    let now = 1700000000000;
    return new MemoryService({
        store: new MemoryMemoryStore(),
        now: () => now,
        idGen: () => `memory_${String(++n).padStart(24, '0').replace(/[^0-9a-f]/g, 'a').slice(0, 24)}`,
        ...overrides
    });
}

function base(over = {}) {
    return { ownerId: 'alice', type: 'fact', content: 'The sky is blue.', ...over };
}

describe('memory-service: creation', () => {
    let svc;
    beforeEach(() => { svc = makeService(); });
    it('creates memory with generated id, owner, defaults', async () => {
        const m = await svc.createMemory(base());
        assert.match(m.memoryId, /^memory_[0-9a-f]{24}$/);
        assert.equal(m.ownerId, 'alice');
        assert.equal(m.status, 'active');
        assert.equal(m.version, 1);
        assert.equal(m.scope, 'global');
        assert.ok(m.createdAt);
    });
    it('accepts all six types', async () => {
        for (const type of ['fact', 'preference', 'decision', 'context', 'lesson', 'summary']) {
            const m = await svc.createMemory(base({ type }));
            assert.equal(m.type, type);
        }
    });
    it('rejects invalid type', async () => {
        await assert.rejects(() => svc.createMemory(base({ type: 'embedding' })), (e) => e.code === 'MEMORY_INVALID_TYPE');
    });
    it('accepts importance 1 and 5', async () => {
        assert.equal((await svc.createMemory(base({ importance: 1 }))).importance, 1);
        assert.equal((await svc.createMemory(base({ importance: 5 }))).importance, 5);
    });
    it('rejects importance 0, 6, non-integer', async () => {
        for (const v of [0, 6, 2.5, '3', NaN]) {
            await assert.rejects(() => svc.createMemory(base({ importance: v })), (e) => e.code === 'MEMORY_INVALID_IMPORTANCE');
        }
    });
    it('rejects empty and whitespace content', async () => {
        await assert.rejects(() => svc.createMemory(base({ content: '' })), (e) => e.code === 'MEMORY_INVALID_CONTENT');
        await assert.rejects(() => svc.createMemory(base({ content: '   ' })), (e) => e.code === 'MEMORY_INVALID_CONTENT');
    });
    it('rejects over-max content', async () => {
        await assert.rejects(() => svc.createMemory(base({ content: 'x'.repeat(10001) })), (e) => e.code === 'MEMORY_INVALID_CONTENT');
    });
    it('accepts max-length content', async () => {
        const m = await svc.createMemory(base({ content: 'y'.repeat(10000) }));
        assert.equal(m.content.length, 10000);
    });
    it('accepts valid metadata with relatedMemoryIds', async () => {
        const m = await svc.createMemory(base({ metadata: { source: 'test', tags: ['a'], confidence: 0.9, relatedMemoryIds: [] } }));
        assert.deepEqual(m.metadata.relatedMemoryIds, []);
    });
    it('rejects non-object metadata and executable values', async () => {
        await assert.rejects(() => svc.createMemory(base({ metadata: 'nope' })), (e) => e.code === 'MEMORY_INVALID_METADATA');
        await assert.rejects(() => svc.createMemory(base({ metadata: { fn: () => 1 } })), (e) => e.code === 'MEMORY_INVALID_METADATA');
        await assert.rejects(() => svc.createMemory(base({ metadata: { relatedMemoryIds: 'x' } })), (e) => e.code === 'MEMORY_INVALID_METADATA');
        await assert.rejects(() => svc.createMemory(base({ metadata: { relatedMemoryIds: ['bad'] } })), (e) => e.code === 'MEMORY_INVALID_METADATA');
    });
    it('rejects oversized metadata', async () => {
        await assert.rejects(() => svc.createMemory(base({ metadata: { blob: 'z'.repeat(9000) } })), (e) => e.code === 'MEMORY_INVALID_METADATA');
    });
});

describe('memory-service: scope', () => {
    let svc;
    beforeEach(() => { svc = makeService(); });
    it('derives global scope', async () => {
        assert.equal((await svc.createMemory(base())).scope, 'global');
    });
    it('derives workspace scope', async () => {
        assert.equal((await svc.createMemory(base({ workspaceId: 'ws_1' }))).scope, 'workspace');
    });
    it('derives conversation scope', async () => {
        assert.equal((await svc.createMemory(base({ conversationId: 'conversation-abc' }))).scope, 'conversation');
    });
    it('derives task scope', async () => {
        const taskId = `task_${'a'.repeat(24)}`;
        assert.equal((await svc.createMemory(base({ taskId }))).scope, 'task');
    });
    it('rejects invalid conversation and task ids', async () => {
        await assert.rejects(() => svc.createMemory(base({ conversationId: 'bad id!!' })), (e) => e.code === 'MEMORY_SCOPE_INVALID');
        await assert.rejects(() => svc.createMemory(base({ taskId: 'nope' })), (e) => e.code === 'MEMORY_SCOPE_INVALID');
    });
    it('rejects task bound to wrong workspace via lookup', async () => {
        const s2 = makeService({ taskLookup: async () => ({ taskId: `task_${'b'.repeat(24)}`, ownerId: 'alice', workspaceId: 'ws_other' }) });
        await assert.rejects(
            () => s2.createMemory(base({ taskId: `task_${'b'.repeat(24)}`, workspaceId: 'ws_mine' })),
            (e) => e.code === 'MEMORY_SCOPE_INVALID'
        );
    });
});

describe('memory-service: CRUD + lifecycle', () => {
    let svc;
    beforeEach(() => { svc = makeService(); });
    it('get/list/update/archive/soft-delete round trip', async () => {
        const m = await svc.createMemory(base());
        assert.deepEqual(await svc.getMemory('alice', m.memoryId), m);
        assert.equal((await svc.listMemories('alice')).length, 1);
        const u = await svc.updateMemory('alice', m.memoryId, { content: 'Updated.' }, 1);
        assert.equal(u.content, 'Updated.');
        assert.equal(u.version, 2);
        const a = await svc.archiveMemory('alice', m.memoryId);
        assert.equal(a.status, 'archived');
        const del = await svc.deleteMemory('alice', m.memoryId);
        assert.equal(del.status, 'deleted');
    });
    it('active -> archived -> active', async () => {
        const m = await svc.createMemory(base());
        await svc.archiveMemory('alice', m.memoryId);
        const back = await svc.updateMemory('alice', m.memoryId, { status: 'active' }, 2);
        assert.equal(back.status, 'active');
    });
    it('archived -> deleted', async () => {
        const m = await svc.createMemory(base());
        await svc.archiveMemory('alice', m.memoryId);
        const del = await svc.deleteMemory('alice', m.memoryId);
        assert.equal(del.status, 'deleted');
    });
    it('deleted cannot get/update/archive/reactivate', async () => {
        const m = await svc.createMemory(base());
        await svc.deleteMemory('alice', m.memoryId);
        await assert.rejects(() => svc.getMemory('alice', m.memoryId), (e) => e.code === 'MEMORY_DELETED');
        await assert.rejects(() => svc.updateMemory('alice', m.memoryId, { content: 'x' }, 2), (e) => e.code === 'MEMORY_DELETED');
        await assert.rejects(() => svc.archiveMemory('alice', m.memoryId), (e) => e.code === 'MEMORY_DELETED');
        await assert.rejects(() => svc.deleteMemory('alice', m.memoryId), (e) => e.code === 'MEMORY_DELETED');
    });
    it('deleted excluded from default list', async () => {
        const m = await svc.createMemory(base());
        await svc.deleteMemory('alice', m.memoryId);
        assert.equal((await svc.listMemories('alice')).length, 0);
    });
});

describe('memory-service: CAS', () => {
    let svc;
    beforeEach(() => { svc = makeService(); });
    it('stale update conflicts', async () => {
        const m = await svc.createMemory(base());
        await svc.updateMemory('alice', m.memoryId, { content: 'v2' }, 1);
        await assert.rejects(() => svc.updateMemory('alice', m.memoryId, { content: 'stale' }, 1), (e) => e.code === 'MEMORY_VERSION_CONFLICT');
    });
    it('missing expectedVersion conflicts', async () => {
        const m = await svc.createMemory(base());
        await assert.rejects(() => svc.updateMemory('alice', m.memoryId, { content: 'x' }), (e) => e.code === 'MEMORY_VERSION_CONFLICT');
    });
    it('archive and delete CAS', async () => {
        const m = await svc.createMemory(base());
        await assert.rejects(() => svc.archiveMemory('alice', m.memoryId, { expectedVersion: 99 }), (e) => e.code === 'MEMORY_VERSION_CONFLICT');
        await svc.archiveMemory('alice', m.memoryId, { expectedVersion: 1 });
        await assert.rejects(() => svc.deleteMemory('alice', m.memoryId, { expectedVersion: 1 }), (e) => e.code === 'MEMORY_VERSION_CONFLICT');
    });
});

describe('memory-service: isolation + secrets', () => {
    let svc;
    beforeEach(() => { svc = makeService(); });
    it('owner isolation: cross-user read/update/archive/delete fail', async () => {
        const m = await svc.createMemory(base({ ownerId: 'alice' }));
        await assert.rejects(() => svc.getMemory('bob', m.memoryId), (e) => e.code === 'MEMORY_NOT_FOUND');
        await assert.rejects(() => svc.updateMemory('bob', m.memoryId, { content: 'hijack' }, 1), (e) => e.code === 'MEMORY_NOT_FOUND');
        await assert.rejects(() => svc.archiveMemory('bob', m.memoryId), (e) => e.code === 'MEMORY_NOT_FOUND');
        await assert.rejects(() => svc.deleteMemory('bob', m.memoryId), (e) => e.code === 'MEMORY_NOT_FOUND');
    });
    it('workspace isolation in list filters', async () => {
        await svc.createMemory(base({ workspaceId: 'ws_a' }));
        await svc.createMemory(base({ workspaceId: 'ws_b' }));
        assert.equal((await svc.listMemories('alice', { workspaceId: 'ws_a' })).length, 1);
    });
    it('forged workspace rejected via verify', async () => {
        const s2 = makeService({ workspaceVerify: async () => { throw new Error('nope'); } });
        await assert.rejects(() => s2.createMemory(base({ workspaceId: 'ws_forged' })), (e) => e.code === 'MEMORY_FORBIDDEN');
    });
    it('rejects credential-like content, allows harmless wording', async () => {
        await assert.rejects(() => svc.createMemory(base({ content: 'my api_key: sk-abcdefgh12345678' })), (e) => e.code === 'MEMORY_SECRET_CONTENT');
        await assert.rejects(() => svc.createMemory(base({ content: 'password= hunter2hunter' })), (e) => e.code === 'MEMORY_SECRET_CONTENT');
        await assert.rejects(() => svc.createMemory(base({ content: 'DATABASE_URL=postgres://u:p@host/db' })), (e) => e.code === 'MEMORY_SECRET_CONTENT');
        const ok = await svc.createMemory(base({ content: 'Our secret recipe for pancakes is love and flour.' }));
        assert.ok(ok.memoryId);
    });
    it('rejects secrets hidden in metadata', async () => {
        await assert.rejects(() => svc.createMemory(base({ metadata: { note: 'token: ghp_abcdefgh12345678' } })), (e) => e.code === 'MEMORY_SECRET_CONTENT');
    });
    it('rejects private-key blocks and bearer tokens', async () => {
        await assert.rejects(() => svc.createMemory(base({ content: 'key:\n-----BEGIN RSA PRIVATE KEY-----\nabc' })), (e) => e.code === 'MEMORY_SECRET_CONTENT');
        await assert.rejects(() => svc.createMemory(base({ content: 'Bearer abcdefgh12345678' })), (e) => e.code === 'MEMORY_SECRET_CONTENT');
    });
    it('list supports conversation/task/type/status filters and limit bounds', async () => {
        const taskId = `task_${'e'.repeat(24)}`;
        await svc.createMemory(base({ conversationId: 'conversation-f1', type: 'fact' }));
        await svc.createMemory(base({ taskId, type: 'summary' }));
        assert.equal((await svc.listMemories('alice', { conversationId: 'conversation-f1' })).length, 1);
        assert.equal((await svc.listMemories('alice', { taskId, type: 'summary' })).length, 1);
        assert.equal((await svc.listMemories('alice', { status: 'archived' })).length, 0);
        await assert.rejects(() => svc.listMemories('alice', { status: 'deleted' }), (e) => e.code === 'MEMORY_LIMIT_INVALID');
        await assert.rejects(() => svc.listMemories('alice', { status: 'bogus' }), (e) => e.code === 'MEMORY_LIMIT_INVALID');
        await assert.rejects(() => svc.listMemories('alice', { limit: 0 }), (e) => e.code === 'MEMORY_LIMIT_INVALID');
        await assert.rejects(() => svc.listMemories('alice', { limit: 101 }), (e) => e.code === 'MEMORY_LIMIT_INVALID');
    });
    it('update validates type/importance/content and rejects empty patch', async () => {
        const m = await svc.createMemory(base());
        await assert.rejects(() => svc.updateMemory('alice', m.memoryId, { type: 'nope' }, 1), (e) => e.code === 'MEMORY_INVALID_TYPE');
        await assert.rejects(() => svc.updateMemory('alice', m.memoryId, { importance: 9 }, 1), (e) => e.code === 'MEMORY_INVALID_IMPORTANCE');
        await assert.rejects(() => svc.updateMemory('alice', m.memoryId, { content: '  ' }, 1), (e) => e.code === 'MEMORY_INVALID_CONTENT');
        await assert.rejects(() => svc.updateMemory('alice', m.memoryId, {}, 1), (e) => e.code === 'MEMORY_INVALID_CONTENT');
        await assert.rejects(() => svc.updateMemory('alice', m.memoryId, { status: 'deleted' }, 1), (e) => e.code === 'MEMORY_LIMIT_INVALID');
    });
    it('concurrent stale writes: only first wins', async () => {
        const m = await svc.createMemory(base());
        const first = await svc.updateMemory('alice', m.memoryId, { content: 'first' }, 1);
        assert.equal(first.version, 2);
        await assert.rejects(() => svc.updateMemory('alice', m.memoryId, { content: 'second' }, 1), (e) => e.code === 'MEMORY_VERSION_CONFLICT');
        const second = await svc.updateMemory('alice', m.memoryId, { content: 'second' }, 2);
        assert.equal(second.version, 3);
    });
    it('task lookup owner mismatch is forbidden', async () => {
        const s2 = makeService({ taskLookup: async () => ({ taskId: `task_${'f'.repeat(24)}`, ownerId: 'bob', workspaceId: null }) });
        await assert.rejects(() => s2.createMemory(base({ taskId: `task_${'f'.repeat(24)}` })), (e) => e.code === 'MEMORY_FORBIDDEN');
    });
    it('createMemoryFromTaskContext inherits ownership and scope', async () => {
        const taskId = `task_${'c'.repeat(24)}`;
        const mem = await svc.createMemoryFromTaskContext(
            { ownerId: 'alice', workspaceId: 'ws_1', conversationId: 'conversation-x1', taskId },
            { type: 'summary', content: 'Task finished well.' }
        );
        assert.equal(mem.ownerId, 'alice');
        assert.equal(mem.taskId, taskId);
        assert.equal(mem.scope, 'task');
    });
});
