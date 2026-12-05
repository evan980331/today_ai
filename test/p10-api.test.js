const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { makeP10Env } = require('./helpers/p10Fixtures');
const { createComputerRouter } = require('../src/routes/computer');

const READ_PLAN = [
    { type: 'browser.navigate', url: 'https://example.test/dashboard' },
    { type: 'browser.screenshot' }
];
const WRITE_PLAN = [
    { type: 'browser.navigate', url: 'https://example.test/form' },
    { type: 'browser.type', selector: '#name', text: 'Comet' },
    { type: 'browser.click', selector: '#submit' }
];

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

test.describe('P10.5 computer use API', () => {
    let env;
    let server;
    let base;

    test.before(async () => {
        env = makeP10Env('p10-api');
        const app = express();
        app.use(express.json({ limit: '100kb' }));
        app.use((req, res, next) => { req.user = { username: req.headers['x-owner'] || null }; next(); });
        app.use('/api/computer', createComputerRouter({ services: env.services }));
        app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message, code: err.code }));
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    test.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        env.cleanup();
    });

    test('1. every endpoint requires an authenticated owner', async () => {
        for (const path of ['/api/computer/drivers', '/api/computer/sessions', '/api/computer/kill-switch']) {
            const out = await request(base, 'GET', path);
            assert.strictEqual(out.status, 401, path);
        }
    });

    test('2. driver listing reports health for every adapter', async () => {
        const out = await request(base, 'GET', '/api/computer/drivers', { owner: env.owner });
        assert.strictEqual(out.status, 200);
        assert.ok(out.body.drivers.some((d) => d.name === 'fake_browser' && d.kind === 'browser'));
        assert.ok(out.body.drivers.some((d) => d.name === 'fake_desktop' && d.kind === 'desktop'));
        const fake = out.body.health.find((h) => h.driver === 'fake_browser');
        assert.strictEqual(fake.available, true);
    });

    test('3. a read-only plan runs immediately and exposes a controlled artifact', async () => {
        const created = await request(base, 'POST', '/api/computer/sessions', {
            owner: env.owner,
            body: {
                taskId: env.task.taskId, workerId: env.worker.workerId, driver: 'fake_browser',
                plan: READ_PLAN, scope: { domains: ['example.test'] }
            }
        });
        assert.strictEqual(created.status, 201);
        assert.strictEqual(created.body.session.status, 'created');

        const started = await request(base, 'POST', `/api/computer/sessions/${created.body.session.sessionId}/start`, {
            owner: env.owner, body: {}
        });
        assert.strictEqual(started.status, 200);
        assert.strictEqual(started.body.session.status, 'completed');
        assert.strictEqual(started.body.artifacts.length, 1);

        const artifactId = started.body.artifacts[0].artifactId;
        const meta = await request(base, 'GET', `/api/computer/artifacts/${artifactId}`, { owner: env.owner });
        assert.strictEqual(meta.status, 200);
        assert.strictEqual(meta.body.artifact.kind, 'screenshot');
        assert.strictEqual(meta.body.contentBase64, undefined);
        const withContent = await request(base, 'GET', `/api/computer/artifacts/${artifactId}?content=1`, { owner: env.owner });
        assert.ok(withContent.body.contentBase64.length > 0);
        const foreign = await request(base, 'GET', `/api/computer/artifacts/${artifactId}`, { owner: env.other });
        assert.strictEqual(foreign.status, 404);
    });

    test('4. a write action waits for an approval and then finishes through the API', async () => {
        const created = await request(base, 'POST', '/api/computer/sessions', {
            owner: env.owner,
            body: {
                taskId: env.task.taskId, workerId: env.worker.workerId, driver: 'fake_browser',
                plan: WRITE_PLAN, scope: { domains: ['example.test'] }, start: true
            }
        });
        assert.strictEqual(created.status, 201);
        assert.strictEqual(created.body.session.status, 'awaiting_approval');
        const pending = created.body.actions.find((a) => a.status === 'awaiting_approval');
        assert.ok(pending);

        const foreign = await request(base, 'POST', `/api/computer/actions/${pending.actionId}/approve`, {
            owner: env.other, body: {}
        });
        assert.strictEqual(foreign.status, 404);

        await env.broker.approve(pending.approvalRequestId, env.owner);
        const approved = await request(base, 'POST', `/api/computer/actions/${pending.actionId}/approve`, {
            owner: env.owner, body: {}
        });
        assert.strictEqual(approved.status, 200);
        assert.strictEqual(approved.body.approved, true);
        // The next step (#submit) is high risk on its own and needs its own decision.
        assert.strictEqual(approved.body.result.session.status, 'awaiting_approval');
        const second = approved.body.result.actions.find((a) => a.status === 'awaiting_approval');
        assert.ok(second);
        assert.notStrictEqual(second.actionId, pending.actionId);
        await env.broker.approve(second.approvalRequestId, env.owner);
        const finished = await request(base, 'POST', `/api/computer/actions/${second.actionId}/approve`, {
            owner: env.owner, body: {}
        });
        assert.strictEqual(finished.body.result.session.status, 'completed');
        assert.strictEqual(finished.body.result.actions.filter((a) => a.status === 'completed').length, 3);
    });

    test('5. sessions and actions are owner scoped', async () => {
        const created = await request(base, 'POST', '/api/computer/sessions', {
            owner: env.owner,
            body: { taskId: env.task.taskId, workerId: env.worker.workerId, driver: 'fake_browser', plan: READ_PLAN, scope: { domains: ['example.test'] } }
        });
        const sessionId = created.body.session.sessionId;
        const foreign = await request(base, 'GET', `/api/computer/sessions/${sessionId}`, { owner: env.other });
        assert.strictEqual(foreign.status, 404);
        const foreignActions = await request(base, 'GET', `/api/computer/sessions/${sessionId}/actions`, { owner: env.other });
        assert.strictEqual(foreignActions.status, 404);
        const mine = await request(base, 'GET', `/api/computer/sessions/${sessionId}/actions`, { owner: env.owner });
        assert.strictEqual(mine.status, 200);
        assert.strictEqual(mine.body.actions.length, 2);
    });

    test('6. invalid plans and unknown drivers return a stable 4xx code', async () => {
        const badPlan = await request(base, 'POST', '/api/computer/sessions', {
            owner: env.owner,
            body: { taskId: env.task.taskId, workerId: env.worker.workerId, driver: 'fake_browser', plan: [{ type: 'browser.evalJs' }] }
        });
        assert.strictEqual(badPlan.status, 400);
        assert.strictEqual(badPlan.body.code, 'COMPUTER_ACTION_UNKNOWN');

        const badDriver = await request(base, 'POST', '/api/computer/sessions', {
            owner: env.owner,
            body: { taskId: env.task.taskId, workerId: env.worker.workerId, driver: 'nope', plan: READ_PLAN }
        });
        assert.strictEqual(badDriver.status, 404);
        assert.strictEqual(badDriver.body.code, 'COMPUTER_DRIVER_NOT_FOUND');

        const badTask = await request(base, 'POST', '/api/computer/sessions', {
            owner: env.owner,
            body: { taskId: 'task_missing', workerId: env.worker.workerId, driver: 'fake_browser', plan: READ_PLAN }
        });
        assert.strictEqual(badTask.status, 404);
    });

    test('7. the kill switch is operator controlled and blocks new sessions', async () => {
        const engaged = await request(base, 'POST', '/api/computer/kill-switch', {
            owner: env.owner, body: { engaged: true, reason: 'incident' }
        });
        assert.strictEqual(engaged.status, 200);
        assert.strictEqual(engaged.body.engaged, true);

        const created = await request(base, 'POST', '/api/computer/sessions', {
            owner: env.owner,
            body: { taskId: env.task.taskId, workerId: env.worker.workerId, driver: 'fake_browser', plan: READ_PLAN, scope: { domains: ['example.test'] } }
        });
        const started = await request(base, 'POST', `/api/computer/sessions/${created.body.session.sessionId}/start`, {
            owner: env.owner, body: {}
        });
        assert.strictEqual(started.body.status, 'failed');
        assert.strictEqual(started.body.killSwitch, true);

        const status = await request(base, 'GET', '/api/computer/kill-switch', { owner: env.owner });
        assert.strictEqual(status.body.engaged, true);

        const cleared = await request(base, 'POST', '/api/computer/kill-switch', {
            owner: env.owner, body: { engaged: false }
        });
        assert.strictEqual(cleared.body.disengaged, true);
    });
});
