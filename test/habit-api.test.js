// P4-11 habit HTTP API tests. Express + habits router, x-test-user
// identity. No sleeps, no network, no DB.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { MemoryService, MemoryMemoryStore } = require('../src/services/memoryService');
const { PreferenceService } = require('../src/services/preferenceService');
const { HabitService, ObservationStore, HabitStore } = require('../src/services/habitService');
const habitsRouter = require('../src/routes/habits');

let server = null;
let baseUrl = null;
let svc = null;
let habits = null;
let seq = 0;

function ob(over = {}) {
    return {
        category: 'response_style', signal: 'requested_shorter',
        value: true, source: 'user_message', ...over
    };
}

async function call(method, path, { user = 'alice', body: payload, query = '' } = {}) {
    const headers = {};
    if (user) headers['x-test-user'] = user;
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}${query}`, {
        method, headers, body: payload !== undefined ? JSON.stringify(payload) : undefined
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
}

before(async () => {
    delete process.env.DATABASE_URL;
    const idGen = (prefix) => `${prefix}_${(++seq).toString(16).padStart(24, '0')}`;
    svc = new MemoryService({
        store: new MemoryMemoryStore(),
        now: () => 1700000000000,
        idGen: () => `memory_${(++seq).toString(16).padStart(24, '0')}`
    });
    const prefs = new PreferenceService({ memories: svc });
    let hseq = 0;
    habits = new HabitService({
        observationStore: new ObservationStore(),
        habitStore: new HabitStore(),
        now: () => 1700000000000,
        idGen: (prefix) => `${prefix}_${(++hseq).toString(16).padStart(24, '0')}`,
        preferenceService: prefs
    });
    const app = express();
    app.use(express.json());
    app.set('habitService', habits);
    app.use('/api', (req, res, next) => {
        const u = req.headers['x-test-user'];
        if (u) req.user = { username: String(u) };
        next();
    });
    app.use('/api', habitsRouter);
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
    habits.observations.clear();
    habits.habits.clear();
});

async function seed(n = 3, over = {}) {
    for (let i = 0; i < n; i += 1) {
        await call('POST', '/api/habits/observations', { body: ob(over) });
    }
}

describe('habit api', () => {
    it('POST observations creates; client ownerId rejected', async () => {
        const r = await call('POST', '/api/habits/observations', { body: ob() });
        assert.equal(r.status, 201);
        assert.match(r.json.observationId, /^obs_/);
        const evil = await call('POST', '/api/habits/observations', { body: { ...ob(), ownerId: 'mallory' } });
        assert.equal(evil.status, 400);
        assert.equal(evil.json.code, 'MEMORY_FORBIDDEN');
    });
    it('observation validation carries structured codes', async () => {
        const c = await call('POST', '/api/habits/observations', { body: ob({ category: 'mood' }) });
        assert.equal(c.json.code, 'HABIT_INVALID_CATEGORY');
        const s = await call('POST', '/api/habits/observations', { body: ob({ signal: 'vibes' }) });
        assert.equal(s.json.code, 'HABIT_INVALID_SIGNAL');
        const f = await call('POST', '/api/habits/observations', { body: ob({ source: 'model_inference' }) });
        assert.equal(f.json.code, 'HABIT_INVALID_SOURCE');
        const v = await call('POST', '/api/habits/observations', { body: ob({ value: { essay: 1 } }) });
        assert.equal(v.json.code, 'HABIT_INVALID_VALUE');
        const u = await call('POST', '/api/habits/observations', { body: { ...ob(), status: 'x' } });
        assert.equal(u.status, 400);
    });
    it('GET observations filters with auth', async () => {
        await seed(2);
        const r = await call('GET', '/api/habits/observations', { query: '?signal=requested_shorter' });
        assert.equal(r.json.returnedCount, 2);
        const anon = await call('GET', '/api/habits/observations', { user: null });
        assert.equal(anon.status, 401);
        const bob = await call('GET', '/api/habits/observations', { user: 'bob' });
        assert.equal(bob.json.returnedCount, 0);
    });
    it('detect patterns without mutating', async () => {
        await seed(4);
        const r = await call('POST', '/api/habits/patterns/detect', { body: {} });
        assert.equal(r.status, 200);
        assert.equal(r.json.totalPatterns, 1);
        assert.equal(r.json.patterns[0].count, 4);
        const listed = await call('GET', '/api/habits');
        assert.equal(listed.json.totalCandidates, 0);
    });
    it('propose candidates then full lifecycle over HTTP', async () => {
        await seed(3);
        const p = await call('POST', '/api/habits/candidates', { body: {} });
        assert.equal(p.status, 201);
        const id = p.json.created[0].habitId;
        const g = await call('GET', `/api/habits/${id}`);
        assert.equal(g.json.state, 'candidate');
        const c = await call('POST', `/api/habits/${id}/confirm`, { body: { expectedVersion: 1 } });
        assert.equal(c.json.state, 'confirmed');
        const stale = await call('POST', `/api/habits/${id}/revoke`, { body: { expectedVersion: 1 } });
        assert.equal(stale.status, 409);
        const v = await call('POST', `/api/habits/${id}/revoke`, { body: { expectedVersion: 2 } });
        assert.equal(v.json.state, 'revoked');
        const a = await call('POST', `/api/habits/${id}/archive`, { body: { expectedVersion: 3 } });
        assert.equal(a.json.state, 'archived');
        const miss = await call('GET', `/api/habits/habit_${'f'.repeat(24)}`);
        assert.equal(miss.status, 404);
    });
    it('reject flow and invalid transitions', async () => {
        await seed(3);
        const p = await call('POST', '/api/habits/candidates', { body: {} });
        const id = p.json.created[0].habitId;
        const r = await call('POST', `/api/habits/${id}/reject`, { body: { expectedVersion: 1 } });
        assert.equal(r.json.state, 'rejected');
        const bad = await call('POST', `/api/habits/${id}/confirm`, { body: { expectedVersion: 2 } });
        assert.equal(bad.status, 409);
        assert.equal(bad.json.code, 'HABIT_INVALID_STATE');
    });
    it('promote creates a preference explicitly', async () => {
        await seed(3);
        const p = await call('POST', '/api/habits/candidates', { body: {} });
        const id = p.json.created[0].habitId;
        await call('POST', `/api/habits/${id}/confirm`, { body: { expectedVersion: 1 } });
        // category is required on promote (never silently mapped); with a
        // category but no content, PreferenceService content validation fires.
        const early = await call('POST', `/api/habits/${id}/promote`, { body: { category: 'response_style', expectedVersion: 2 } });
        assert.equal(early.status, 400);
        assert.equal(early.json.code, 'MEMORY_INVALID_CONTENT');
        const pr = await call('POST', `/api/habits/${id}/promote`, {
            body: { category: 'response_style', content: 'User confirmed concise style.', expectedVersion: 2 }
        });
        assert.equal(pr.status, 201);
        assert.equal(pr.json.preference.preference.source, 'user_confirmed');
        const twice = await call('POST', `/api/habits/${id}/promote`, {
            body: { category: 'response_style', content: 'Again.', expectedVersion: 2 }
        });
        assert.equal(twice.status, 409);
    });
    it('context endpoint excludes candidates by default', async () => {
        await seed(3);
        await call('POST', '/api/habits/candidates', { body: {} });
        const empty = await call('POST', '/api/habits/context', { body: {} });
        assert.equal(empty.json.context, '');
        const listed = await call('GET', '/api/habits', { query: '?state=candidate' });
        const id = listed.json.habits[0].habitId;
        await call('POST', `/api/habits/${id}/confirm`, { body: { expectedVersion: 1 } });
        const full = await call('POST', '/api/habits/context', { body: {} });
        assert.ok(full.json.context.includes('<observed_habits>'));
        const withCand = await call('POST', '/api/habits/context', { body: { includeCandidates: 'yes' } });
        assert.equal(withCand.status, 400);
    });
    it('rejects ownerId and unknown fields everywhere', async () => {
        const a = await call('POST', '/api/habits/patterns/detect', { body: { ownerId: 'mallory' } });
        assert.equal(a.status, 400);
        const b = await call('POST', '/api/habits/candidates', { body: { minOccurrences: 2, owner: 'x' } });
        assert.equal(b.status, 400);
        const c = await call('GET', '/api/habits?ownerId=mallory');
        assert.equal(c.status, 400);
        const d = await call('POST', '/api/habits/context', { body: { limit: 5, bogus: 1 } });
        assert.equal(d.status, 400);
    });
    it('state filter and missing-version transitions', async () => {
        await seed(3);
        const p = await call('POST', '/api/habits/candidates', { body: {} });
        const id = p.json.created[0].habitId;
        const nov = await call('POST', `/api/habits/${id}/confirm`, { body: {} });
        assert.equal(nov.status, 409);
        assert.equal(nov.json.code, 'HABIT_VERSION_CONFLICT');
        const badTask = await call('POST', '/api/habits/observations', { body: ob({ taskId: 'bad' }) });
        assert.equal(badTask.status, 400);
        const f = await call('GET', '/api/habits', { query: '?state=candidate' });
        assert.equal(f.json.returnedCount, 1);
        const badState = await call('GET', '/api/habits', { query: '?state=vibes' });
        assert.equal(badState.status, 400);
    });
    it('malformed ids and cross-user access fail closed', async () => {
        const bad = await call('GET', '/api/habits/not-an-id');
        assert.equal(bad.status, 404);
        await seed(3);
        const p = await call('POST', '/api/habits/candidates', { body: {} });
        const g = await call('GET', `/api/habits/${p.json.created[0].habitId}`, { user: 'bob' });
        assert.equal(g.status, 404);
        const cf = await call('POST', `/api/habits/${p.json.created[0].habitId}/confirm`, { user: 'bob', body: { expectedVersion: 1 } });
        assert.equal(cf.status, 404);
    });
});
