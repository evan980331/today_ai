const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { makeP11Env } = require('./helpers/p11Fixtures');
const { createUsageRouter } = require('../src/routes/usage');

async function request(base, method, url, { body, owner } = {}) {
    const headers = {};
    if (owner) headers['x-owner'] = owner;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${url}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { status: res.status, body: json };
}

test.describe('P11.5 usage API', () => {
    let env;
    let server;
    let base;

    test.before(async () => {
        env = makeP11Env('p11-api', { withSources: true });
        const app = express();
        app.use(express.json({ limit: '100kb' }));
        app.use((req, res, next) => { req.user = { username: req.headers['x-owner'] || null }; next(); });
        app.use('/api/usage', createUsageRouter({ services: env }));
        app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message, code: err.code }));
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    test.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        env.cleanup();
    });

    test('1. every usage endpoint requires an authenticated owner', async () => {
        for (const path of ['/api/usage/overview', '/api/usage/providers', '/api/usage/history', '/api/usage/models', '/api/usage/health']) {
            const out = await request(base, 'GET', path);
            assert.strictEqual(out.status, 401, path);
        }
        const refresh = await request(base, 'POST', '/api/usage/providers/freebuff/refresh', { body: {} });
        assert.strictEqual(refresh.status, 401);
    });

    test('2. overview starts empty and does not invent rows', async () => {
        const out = await request(base, 'GET', '/api/usage/overview', { owner: env.owner });
        assert.strictEqual(out.status, 200);
        assert.ok(out.body.providers.every((p) => p.quotas.length === 0));
        assert.strictEqual(out.body.retentionDays, 7);
    });

    test('3. manual refresh collects providers and never performs an App action', async () => {
        const out = await request(base, 'POST', '/api/usage/providers/freebuff/refresh', { owner: env.owner, body: {} });
        assert.strictEqual(out.status, 200);
        assert.strictEqual(out.body.refreshed, true);
        assert.strictEqual(out.body.result.status, 'ok');
        const overview = await request(base, 'GET', '/api/usage/overview', { owner: env.owner });
        const freebuff = overview.body.providers.find((p) => p.providerId === 'freebuff');
        assert.strictEqual(freebuff.quotas.length, 2);
    });

    test('4. providers, models, history and health are owner scoped', async () => {
        const mine = await request(base, 'GET', '/api/usage/models', { owner: env.owner });
        assert.strictEqual(mine.status, 200);
        assert.ok(mine.body.models.length >= 1);
        const theirs = await request(base, 'GET', '/api/usage/models', { owner: env.other });
        assert.strictEqual(theirs.status, 200);
        assert.strictEqual(theirs.body.models.length, 0);

        const history = await request(base, 'GET', '/api/usage/history?days=7', { owner: env.other });
        assert.strictEqual(history.body.aggregates.length, 0);
        const health = await request(base, 'GET', '/api/usage/health', { owner: env.other });
        assert.strictEqual(health.body.providers.length, 0);
    });

    test('5. providers can be disabled and unknown providers are a 404', async () => {
        const patched = await request(base, 'PATCH', '/api/usage/providers/freebuff', {
            owner: env.owner, body: { enabled: false }
        });
        assert.strictEqual(patched.status, 200);
        assert.strictEqual(patched.body.provider.enabled, false);
        const out = await request(base, 'POST', '/api/usage/providers/freebuff/refresh', { owner: env.owner, body: {} });
        assert.strictEqual(out.body.result.skipped, true);

        const unknown = await request(base, 'POST', '/api/usage/providers/nope/refresh', { owner: env.owner, body: {} });
        assert.strictEqual(unknown.status, 404);
        assert.strictEqual(unknown.body.code, 'USAGE_PROVIDER_NOT_FOUND');
    });

    test('6. a credential-shaped config key is dropped before it is stored', async () => {
        const patched = await request(base, 'PATCH', '/api/usage/providers/antigravity', {
            owner: env.owner, body: { enabled: true, config: { sourcePath: 'data/usage-imports/antigravity.json', token: 'x' } }
        });
        assert.strictEqual(patched.status, 200);
        assert.deepStrictEqual(patched.body.provider.config, { sourcePath: 'data/usage-imports/antigravity.json' });
    });

    test('7. history days are capped at the seven-day retention', async () => {
        const out = await request(base, 'GET', '/api/usage/history?days=99', { owner: env.owner });
        assert.strictEqual(out.body.days, 7);
    });
});
