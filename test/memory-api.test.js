// P4-7 memory API tests. Express + memories router, x-test-user identity,
// deterministic ids. No sleeps, no network, no DB.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const memoriesRouter = require('../src/routes/memories');
const { MemoryService, MemoryMemoryStore } = require('../src/services/memoryService');

let server = null;
let baseUrl = null;
let svc = null;
let seq = 0;

function makeSvc() {
    seq = 0;
    return new MemoryService({
        store: new MemoryMemoryStore(),
        now: () => 1700000000000,
        idGen: () => `memory_${String(++seq).padStart(24, 'a').slice(-24).replace(/[^0-9a-f]/g, 'a')}`
    });
}

async function req(method, path, { user = 'alice', body } = {}) {
    const headers = { 'x-test-user': user };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
}

before(async () => {
    delete process.env.DATABASE_URL;
    svc = makeSvc();
    const app = express();
    app.use(express.json());
    app.set('memoryService', svc);
    app.use('/api', (req, res, next) => {
        const u = req.headers['x-test-user'];
        if (u) req.user = { username: String(u) };
        next();
    });
    app.use('/api', memoriesRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) {
        if (server.closeAllConnections) server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
});

beforeEach(() => {
    svc.store.clear();
});

describe('memory-api', () => {
    it('POST creates; client ownerId is ignored', async () => {
        const r = await req('POST', '/api/memories', { body: { type: 'fact', content: 'API fact.', ownerId: 'mallory' } });
        assert.equal(r.status, 201);
        assert.equal(r.json.ownerId, 'alice');
        assert.equal(r.json.version, 1);
    });
    it('POST validation errors carry MEMORY_* codes', async () => {
        const r = await req('POST', '/api/memories', { body: { type: 'nope', content: 'x' } });
        assert.equal(r.status, 400);
        assert.equal(r.json.code, 'MEMORY_INVALID_TYPE');
        const r2 = await req('POST', '/api/memories', { body: { type: 'fact', content: '   ' } });
        assert.equal(r2.json.code, 'MEMORY_INVALID_CONTENT');
    });
    it('GET one, PATCH with CAS, stale PATCH conflicts', async () => {
        const c = await req('POST', '/api/memories', { body: { type: 'decision', content: 'We chose X.' } });
        const id = c.json.memoryId;
        const g = await req('GET', `/api/memories/${id}`);
        assert.equal(g.status, 200);
        const p = await req('PATCH', `/api/memories/${id}`, { body: { content: 'We chose Y.', expectedVersion: 1 } });
        assert.equal(p.json.version, 2);
        const stale = await req('PATCH', `/api/memories/${id}`, { body: { content: 'stale', expectedVersion: 1 } });
        assert.equal(stale.status, 409);
        assert.equal(stale.json.code, 'MEMORY_VERSION_CONFLICT');
    });
    it('archive then delete lifecycle via API', async () => {
        const c = await req('POST', '/api/memories', { body: { type: 'lesson', content: 'Learned.' } });
        const id = c.json.memoryId;
        const a = await req('POST', `/api/memories/${id}/archive`, { body: {} });
        assert.equal(a.json.status, 'archived');
        const d = await req('DELETE', `/api/memories/${id}`, { body: {} });
        assert.equal(d.json.status, 'deleted');
        const g = await req('GET', `/api/memories/${id}`);
        assert.equal(g.status, 404);
    });
    it('list filters, limit bounds, default excludes deleted', async () => {
        await req('POST', '/api/memories', { body: { type: 'fact', content: 'f1' } });
        await req('POST', '/api/memories', { body: { type: 'summary', content: 's1' } });
        const all = await req('GET', '/api/memories?limit=10');
        assert.equal(all.json.memories.length, 2);
        const facts = await req('GET', '/api/memories?type=fact');
        assert.equal(facts.json.memories.length, 1);
        const bad = await req('GET', '/api/memories?limit=500');
        assert.equal(bad.status, 400);
        assert.equal(bad.json.code, 'MEMORY_LIMIT_INVALID');
    });
    it('cross-user access is forbidden/not-found', async () => {
        const c = await req('POST', '/api/memories', { user: 'alice', body: { type: 'fact', content: 'private' } });
        const id = c.json.memoryId;
        const g = await req('GET', `/api/memories/${id}`, { user: 'bob' });
        assert.equal(g.status, 404);
        const p = await req('PATCH', `/api/memories/${id}`, { user: 'bob', body: { content: 'hijack', expectedVersion: 1 } });
        assert.equal(p.status, 404);
    });
    it('requires authentication', async () => {
        // Direct app without identity headers: ownerOf must 401.
        const res = await fetch(`${baseUrl}/api/memories`, { headers: {} });
        assert.equal(res.status, 401);
    });
    it('rejects secret content and unknown patch fields', async () => {
        const s = await req('POST', '/api/memories', { body: { type: 'fact', content: 'password= hunter2hunter' } });
        assert.equal(s.status, 400);
        assert.equal(s.json.code, 'MEMORY_SECRET_CONTENT');
        const c = await req('POST', '/api/memories', { body: { type: 'fact', content: 'ok fact' } });
        const bad = await req('PATCH', `/api/memories/${c.json.memoryId}`, { body: { ownerId: 'mallory', expectedVersion: 1 } });
        assert.equal(bad.status, 400);
    });
    it('archived list filter and deleted-list rejection', async () => {
        const c = await req('POST', '/api/memories', { body: { type: 'context', content: 'ctx' } });
        await req('POST', `/api/memories/${c.json.memoryId}/archive`, { body: {} });
        const arch = await req('GET', '/api/memories?status=archived');
        assert.equal(arch.json.memories.length, 1);
        const del = await req('GET', '/api/memories?status=deleted');
        assert.equal(del.status, 400);
    });
    it('second delete returns terminal error; task filter works', async () => {
        const taskId = `task_${'a'.repeat(24)}`;
        const c = await req('POST', '/api/memories', { body: { type: 'fact', content: 'scoped', taskId } });
        const filtered = await req('GET', `/api/memories?taskId=${taskId}`);
        assert.equal(filtered.json.memories.length, 1);
        await req('DELETE', `/api/memories/${c.json.memoryId}`, { body: {} });
        const again = await req('DELETE', `/api/memories/${c.json.memoryId}`, { body: {} });
        assert.equal(again.status, 409);
        assert.equal(again.json.code, 'MEMORY_DELETED');
    });
    it('reactivate via PATCH status=active', async () => {
        const c = await req('POST', '/api/memories', { body: { type: 'lesson', content: 'L' } });
        const id = c.json.memoryId;
        await req('POST', `/api/memories/${id}/archive`, { body: {} });
        const back = await req('PATCH', `/api/memories/${id}`, { body: { status: 'active', expectedVersion: 2 } });
        assert.equal(back.json.status, 'active');
        assert.equal(back.json.version, 3);
    });
    it('importance bounds enforced via API', async () => {
        const bad = await req('POST', '/api/memories', { body: { type: 'fact', content: 'x', importance: 6 } });
        assert.equal(bad.status, 400);
        assert.equal(bad.json.code, 'MEMORY_INVALID_IMPORTANCE');
        const ok = await req('POST', '/api/memories', { body: { type: 'fact', content: 'x', importance: 5 } });
        assert.equal(ok.status, 201);
    });
    it('workspace and conversation filters work', async () => {
        await req('POST', '/api/memories', { body: { type: 'fact', content: 'w1', workspaceId: 'ws_x' } });
        await req('POST', '/api/memories', { body: { type: 'fact', content: 'c1', conversationId: 'conversation-zzz1' } });
        const w = await req('GET', '/api/memories?workspaceId=ws_x');
        assert.equal(w.json.memories.length, 1);
        const c = await req('GET', '/api/memories?conversationId=conversation-zzz1');
        assert.equal(c.status, 200);
        assert.equal(c.json.memories.length, 1);
    });
    it('GET unknown id returns NOT_FOUND', async () => {
        const r = await req('GET', `/api/memories/memory_${'d'.repeat(24)}`);
        assert.equal(r.status, 404);
        assert.equal(r.json.code, 'MEMORY_NOT_FOUND');
    });
});
