const test = require('node:test');
const assert = require('node:assert');
const { makeP10Env } = require('./helpers/p10Fixtures');
const { createFakeBrowserDriver } = require('../src/services/computer/drivers/fakeBrowserDriver');
const { CanonicalEventStream } = require('../src/services/events/canonicalEventStream');
const { getAppliedMigrations } = require('../src/db/sqliteMigrator');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readPlan(n = 3) {
    return [
        { type: 'browser.navigate', url: 'https://example.test/start' },
        { type: 'browser.scroll', deltaY: 100 },
        { type: 'browser.screenshot' }
    ].slice(0, n);
}

test.describe('P10.4 sessions, checkpoints and canonical events', () => {
    let env;
    test.beforeEach(() => { env = makeP10Env('p10-session'); });
    test.afterEach(() => env.cleanup());

    test('1. a full session completes with checkpoints and ordered events', async () => {
        const created = env.services.sessions.create({
            ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
            driver: 'fake_browser', plan: readPlan(), scope: { domains: ['example.test'] }
        });
        const view = await env.services.sessions.start(created.session.sessionId, env.owner);
        assert.strictEqual(view.session.status, 'completed');
        assert.strictEqual(view.session.nextIndex, 3);
        assert.ok(view.actions.every((a) => a.status === 'completed'));
        assert.strictEqual(view.checkpoint.resumable, false);
        assert.strictEqual(view.artifacts.length, 1);
        assert.strictEqual(view.artifacts[0].kind, 'screenshot');
        assert.match(view.artifacts[0].sha256, /^[0-9a-f]{64}$/);

        const streamId = view.session.streamId;
        assert.ok(streamId);
        const events = env.services.sessions.events.list({ streamId, ownerId: env.owner });
        const types = events.map((e) => e.type);
        assert.strictEqual(types[0], 'computer.session.created');
        assert.ok(types.includes('computer.session.started'));
        assert.ok(types.includes('computer.action.completed'));
        assert.strictEqual(types[types.length - 1], 'computer.session.completed');
        for (let i = 1; i < events.length; i += 1) assert.ok(events[i].seq > events[i - 1].seq);
        // Screenshot bytes are an artifact reference, never an event payload.
        const completedAction = events.find((e) => e.type === 'computer.action.completed');
        assert.strictEqual(JSON.stringify(completedAction.data).includes('base64'), false);
    });

    test('2. pause stops between actions and resume continues from the checkpoint', async () => {
        const slow = createFakeBrowserDriver({ delayMs: 120 });
        const services = env.services;
        services.drivers.get('fake_browser');
        services.sessions.drivers.drivers.set('fake_browser', slow);
        const created = services.sessions.create({
            ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
            driver: 'fake_browser', plan: readPlan(), scope: { domains: ['example.test'] }
        });
        const running = services.sessions.start(created.session.sessionId, env.owner);
        await sleep(40);
        services.sessions.pause(created.session.sessionId, env.owner);
        const paused = await running;
        assert.strictEqual(paused.session.status, 'paused');
        assert.ok(paused.session.nextIndex < 3);
        assert.ok(paused.recoverable);
        const resumed = await services.sessions.resume(created.session.sessionId, env.owner);
        assert.strictEqual(resumed.session.status, 'completed');
    });

    test('3. cancel interrupts a running session and skips the rest', async () => {
        const slow = createFakeBrowserDriver({ delayMs: 100 });
        env.services.sessions.drivers.drivers.set('fake_browser', slow);
        const created = env.services.sessions.create({
            ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
            driver: 'fake_browser', plan: readPlan(), scope: { domains: ['example.test'] }
        });
        const running = env.services.sessions.start(created.session.sessionId, env.owner);
        await sleep(30);
        const cancelled = env.services.sessions.cancel(created.session.sessionId, env.owner, { reason: 'stop' });
        assert.strictEqual(cancelled.session.status, 'cancelled');
        const view = await running;
        assert.strictEqual(view.session.status, 'cancelled');
        assert.strictEqual(view.session.endedAt !== null, true);
        assert.ok(view.actions.some((a) => a.status === 'planned' || a.status === 'completed'));
    });

    test('4. a driver timeout is bounded, retried a limited number of times and fails the session', async () => {
        const slow = createFakeBrowserDriver({ delayMs: 400 });
        env.services.sessions.drivers.drivers.set('fake_browser', slow);
        const created = env.services.sessions.create({
            ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
            driver: 'fake_browser',
            plan: [{ type: 'browser.navigate', url: 'https://example.test/', timeoutMs: 120, retries: 1 }],
            scope: { domains: ['example.test'] }
        });
        const started = Date.now();
        const view = await env.services.sessions.start(created.session.sessionId, env.owner);
        const elapsed = Date.now() - started;
        assert.strictEqual(view.session.status, 'failed');
        assert.strictEqual(view.session.lastError, 'COMPUTER_TIMEOUT');
        assert.ok(elapsed < 2500, `timeout should be bounded, took ${elapsed}ms`);
    });

    test('5. a retryable driver fault succeeds on the retry', async () => {
        const flaky = createFakeBrowserDriver({
            failures: { 'browser.scroll': { code: 'COMPUTER_TIMEOUT', retryable: true, times: 1 } }
        });
        env.services.sessions.drivers.drivers.set('fake_browser', flaky);
        const created = env.services.sessions.create({
            ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
            driver: 'fake_browser',
            plan: [{ type: 'browser.navigate', url: 'https://example.test/' }, { type: 'browser.scroll', retries: 1 }],
            scope: { domains: ['example.test'] }
        });
        const view = await env.services.sessions.start(created.session.sessionId, env.owner);
        assert.strictEqual(view.session.status, 'completed');
    });

    test('6. crash recovery: state lost is not resumable, a transient failure is', async () => {
        const lost = createFakeBrowserDriver({ failures: { 'browser.scroll': { code: 'COMPUTER_STATE_LOST', retryable: false } } });
        env.services.sessions.drivers.drivers.set('fake_browser', lost);
        const created = env.services.sessions.create({
            ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
            driver: 'fake_browser',
            plan: [{ type: 'browser.navigate', url: 'https://example.test/' }, { type: 'browser.scroll' }],
            scope: { domains: ['example.test'] }
        });
        const view = await env.services.sessions.start(created.session.sessionId, env.owner);
        assert.strictEqual(view.session.status, 'failed');
        assert.strictEqual(view.checkpoint.resumable, false);
        const recovered = await env.services.sessions.recover(created.session.sessionId, env.owner);
        assert.strictEqual(recovered.recovered, false);
        assert.strictEqual(recovered.code, 'COMPUTER_STATE_LOST');
    });

    test('7. recovery resumes from the checkpoint after a transient failure', async () => {
        const transient = createFakeBrowserDriver({
            failures: { 'browser.navigate': { code: 'COMPUTER_DRIVER_CRASHED', retryable: false, times: 1 } }
        });
        env.services.sessions.drivers.drivers.set('fake_browser', transient);
        const created = env.services.sessions.create({
            ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
            driver: 'fake_browser',
            plan: [{ type: 'browser.navigate', url: 'https://example.test/' }, { type: 'browser.screenshot' }],
            scope: { domains: ['example.test'] }
        });
        const view = await env.services.sessions.start(created.session.sessionId, env.owner);
        assert.strictEqual(view.session.status, 'failed');
        assert.strictEqual(view.checkpoint.resumable, true);
        const recovered = await env.services.sessions.recover(created.session.sessionId, env.owner);
        assert.strictEqual(recovered.session.status, 'completed');
    });

    test('8. expectations are verified after the action', async () => {
        const created = env.services.sessions.create({
            ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
            driver: 'fake_browser',
            plan: [{ type: 'browser.navigate', url: 'https://example.test/ok', expect: { urlIncludes: 'https://example.test/ok' } }],
            scope: { domains: ['example.test'] }
        });
        const view = await env.services.sessions.start(created.session.sessionId, env.owner);
        assert.strictEqual(view.session.status, 'completed');

        const failing = env.services.sessions.create({
            ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
            driver: 'fake_browser',
            plan: [{ type: 'browser.navigate', url: 'https://example.test/ok', expect: { urlIncludes: 'never-there' } }],
            scope: { domains: ['example.test'] }
        });
        const failed = await env.services.sessions.start(failing.session.sessionId, env.owner);
        assert.strictEqual(failed.session.status, 'failed');
        assert.strictEqual(failed.session.lastError, 'COMPUTER_EXPECTATION_FAILED');
    });

    test('9. canonical events redact secrets and replay by seq', () => {
        const events = new CanonicalEventStream({ db: env.ctx.db, logger: null });
        const stream = events.open({ ownerId: env.owner, taskId: env.task.taskId });
        events.append({
            streamId: stream.streamId, type: 'computer.action.requested',
            data: { actionId: 'a1', token: 'super-secret', authorization: 'Bearer abc', note: 'ok' }
        });
        events.append({ streamId: stream.streamId, type: 'computer.action.completed', data: { actionId: 'a1' } });
        const replayed = events.list({ streamId: stream.streamId, ownerId: env.owner, since: 1 });
        assert.strictEqual(replayed.length, 1);
        assert.strictEqual(replayed[0].type, 'computer.action.completed');
        const all = events.list({ streamId: stream.streamId, ownerId: env.owner });
        assert.strictEqual(all[0].data.token, '[REDACTED]');
        assert.strictEqual(all[0].data.authorization, '[REDACTED]');
        assert.strictEqual(all[0].data.note, 'ok');
    });

    test('10. migration 015 is additive: P9 tables still exist and versions applied', () => {
        const applied = getAppliedMigrations(env.ctx.db);
        assert.ok(applied.has(14));
        assert.ok(applied.has(15));
        const tables = env.ctx.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
        for (const name of ['computer_sessions', 'computer_actions', 'computer_checkpoints', 'computer_artifacts', 'computer_kill_switches']) {
            assert.ok(tables.includes(name), `${name} should exist`);
        }
        for (const name of ['event_streams', 'canonical_events', 'permission_requests', 'worker_driver_bindings', 'tasks']) {
            assert.ok(tables.includes(name), `${name} must be preserved`);
        }
    });
});
