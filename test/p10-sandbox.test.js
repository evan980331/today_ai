// P10.8 session sandbox: concurrency, deadline, artifact budget, isolation,
// cleanup and stale-session sweeping (fake drivers only).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { makeP10Env } = require('./helpers/p10Fixtures');
const { ComputerSessionSandbox } = require('../src/services/computer/sessionSandbox');

const READ_PLAN = [
    { type: 'browser.navigate', url: 'https://example.test/dashboard' },
    { type: 'browser.screenshot' }
];
const SHOT_PLAN = [{ type: 'browser.screenshot' }];
const THREE_STEPS = [
    { type: 'browser.navigate', url: 'https://example.test/' },
    { type: 'browser.navigate', url: 'https://example.test/a' },
    { type: 'browser.navigate', url: 'https://example.test/b' }
];

function create(env, plan, extra = {}) {
    return env.services.sessions.create({
        ownerId: env.owner, taskId: env.task.taskId, workerId: env.worker.workerId,
        driver: 'fake_browser', plan, scope: { domains: ['example.test'] }, ...extra
    });
}

test.describe('P10.8 session sandbox and resource limits', () => {
    test('1. active sessions per owner are bounded', () => {
        const env = makeP10Env('p10-sandbox-concurrency');
        try {
            const sandbox = new ComputerSessionSandbox({ maxConcurrentSessions: 2 });
            env.services.sessions.sandbox = sandbox;
            env.services.artifacts.sandbox = sandbox;
            create(env, READ_PLAN);
            create(env, READ_PLAN);
            assert.throws(() => create(env, READ_PLAN), (err) => err.code === 'COMPUTER_SESSION_LIMIT' && err.status === 429);
            assert.strictEqual(env.services.sessions.sandbox.describe().maxConcurrentSessions, 2);
        } finally {
            env.cleanup();
        }
    });

    test('2. a plan over the step budget is refused before any row exists', () => {
        const env = makeP10Env('p10-sandbox-steps');
        try {
            env.services.sessions.sandbox = new ComputerSessionSandbox({ maxSessionSteps: 2 });
            assert.throws(() => create(env, THREE_STEPS), (err) => err.code === 'COMPUTER_SESSION_STEPS_EXCEEDED');
            const count = env.ctx.db.prepare('SELECT COUNT(*) c FROM computer_sessions').get().c;
            assert.strictEqual(count, 0);
        } finally {
            env.cleanup();
        }
    });

    test('3. an expired session fails instead of running', async () => {
        const env = makeP10Env('p10-sandbox-deadline');
        try {
            env.services.sessions.sandbox = new ComputerSessionSandbox({ maxSessionMs: 1000 });
            const created = create(env, READ_PLAN);
            // Pretend the session was created long ago.
            const old = new Date(Date.now() - 60000).toISOString();
            env.ctx.db.prepare('UPDATE computer_sessions SET created_at = ?, started_at = ? WHERE session_id = ?')
                .run(old, old, created.session.sessionId);
            const out = await env.services.sessions.start(created.session.sessionId, env.owner);
            assert.strictEqual(out.session.status, 'failed');
            assert.strictEqual(out.session.lastError, 'COMPUTER_SESSION_TIMEOUT');
        } finally {
            env.cleanup();
        }
    });

    test('4. the artifact budget stops a session that writes too much', async () => {
        const env = makeP10Env('p10-sandbox-artifacts');
        try {
            env.services.sessions.sandbox = new ComputerSessionSandbox({ maxArtifactBytesPerSession: 100 });
            env.services.artifacts.sandbox = env.services.sessions.sandbox;
            const created = create(env, [...SHOT_PLAN, ...SHOT_PLAN]);
            const out = await env.services.sessions.start(created.session.sessionId, env.owner);
            assert.strictEqual(out.session.status, 'failed');
            const action = out.actions.find((a) => a.errorCode === 'COMPUTER_ARTIFACT_QUOTA');
            assert.ok(action, JSON.stringify(out.actions.map((a) => a.errorCode)));
            assert.strictEqual(out.artifacts.length, 1, 'only the first artifact fits the budget');
        } finally {
            env.cleanup();
        }
    });

    test('5. each session writes into its own artifact directory', async () => {
        const env = makeP10Env('p10-sandbox-dirs');
        try {
            const first = create(env, SHOT_PLAN);
            await env.services.sessions.start(first.session.sessionId, env.owner);
            const second = create(env, SHOT_PLAN);
            await env.services.sessions.start(second.session.sessionId, env.owner);
            const rows = env.ctx.db.prepare('SELECT session_id, rel_path FROM computer_artifacts ORDER BY created_at').all();
            assert.strictEqual(rows.length, 2);
            for (const row of rows) {
                assert.ok(row.rel_path.startsWith(`sessions/${row.session_id}/`), row.rel_path);
            }
            assert.notStrictEqual(rows[0].rel_path, rows[1].rel_path);
        } finally {
            env.cleanup();
        }
    });

    test('6. finishing a session closes its driver and removes its temp directory', async () => {
        const env = makeP10Env('p10-sandbox-cleanup');
        try {
            const created = create(env, SHOT_PLAN);
            const sessionId = created.session.sessionId;
            const driver = env.services.sessions._driverFor({ ...created.session });
            await env.services.sessions.start(sessionId, env.owner);
            assert.strictEqual(driver.state.closed, true);
            assert.strictEqual(env.services.sessions._driversBySession.has(sessionId), false);
            assert.strictEqual(fs.existsSync(env.services.sessions.sandbox.tempDirectoryFor(sessionId)), false);
        } finally {
            env.cleanup();
        }
    });

    test('7. stale running sessions are swept to failed and still recover only with a checkpoint', async () => {
        const env = makeP10Env('p10-sandbox-sweep');
        try {
            env.services.sessions.sandbox = new ComputerSessionSandbox({ maxSessionMs: 1000 });
            const created = create(env, READ_PLAN);
            const sessionId = created.session.sessionId;
            env.ctx.db.prepare('UPDATE computer_sessions SET status = ?, started_at = ? WHERE session_id = ?')
                .run('running', new Date(Date.now() - 60000).toISOString(), sessionId);
            const swept = env.services.sessions.sweepStale(env.owner);
            assert.strictEqual(swept.failed, 1);
            const row = env.services.sessions.view(sessionId, env.owner).session;
            assert.strictEqual(row.status, 'failed');
            assert.strictEqual(row.lastError, 'COMPUTER_SESSION_TIMEOUT');
            const recovered = await env.services.sessions.recover(sessionId, env.owner);
            assert.strictEqual(recovered.recovered, false);
        } finally {
            env.cleanup();
        }
    });

    test('8. the session view exposes the sandbox limits, not raw OS state', () => {
        const env = makeP10Env('p10-sandbox-view');
        try {
            const created = create(env, READ_PLAN);
            const sandbox = created.sandbox;
            assert.strictEqual(sandbox.osSandbox, false);
            assert.ok(sandbox.maxConcurrentSessions >= 1);
            assert.ok(sandbox.note.includes('no OS-level sandbox'));
            assert.ok(!JSON.stringify(sandbox).includes('C:\\'));
        } finally {
            env.cleanup();
        }
    });
});
