const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const { repositoriesFor } = require('../src/db/sqliteUnitOfWork');
const { CanonicalEventStream, boundPayload, EVENT_TYPES } = require('../src/services/events/canonicalEventStream');

const OWNER = 'owner_p9_events';
const OTHER = 'owner_p9_other';
let seq = 0;

function seed(db, ownerId = OWNER) {
    seq += 1;
    const repos = repositoriesFor(db);
    const project = repos.projects.ensure({ projectId: `proj_p9_ev_${seq}`, name: 'P9' });
    const workspace = repos.workspaces.ensure({
        workspaceId: `ws_p9_ev_${seq}`, projectId: project.projectId,
        name: 'P9 ws', rootPath: process.cwd(), ownerId
    });
    const task = repos.tasks.createRich({
        projectId: project.projectId, workspaceId: workspace.workspaceId,
        ownerId, title: 'event task', goal: 'emit events'
    });
    return { repos, project, workspace, task };
}

test.describe('P9.2 canonical event stream', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p9-events'); });
    test.afterEach(() => ctx.cleanup());

    test('1. migration 014 creates p9 tables and a monotonic per-stream seq', () => {
        const version = ctx.db.prepare('SELECT MAX(version) v FROM schema_migrations').get();
        assert.strictEqual(version.v, 16);
        for (const table of ['event_streams', 'canonical_events', 'worker_driver_bindings', 'permission_requests', 'voice_credentials', 'repo_bootstraps', 'project_configs', 'extension_packages']) {
            assert.ok(ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table), `${table} must exist`);
        }
        const { task } = seed(ctx.db);
        const stream = new CanonicalEventStream({ db: ctx.db, logger: null });
        const opened = stream.open({ ownerId: OWNER, taskId: task.taskId });
        const first = stream.append({ streamId: opened.streamId, type: 'run.started', data: { runId: 'run_1' } });
        const second = stream.append({ streamId: opened.streamId, type: 'message.delta', data: { text: 'hi' } });
        assert.strictEqual(first.seq, 1);
        assert.strictEqual(second.seq, 2);
        assert.ok(first.eventId && first.createdAt);
    });

    test('2. replay with since is exact and owner scoped', () => {
        const { task } = seed(ctx.db);
        const stream = new CanonicalEventStream({ db: ctx.db, logger: null });
        const opened = stream.open({ ownerId: OWNER, taskId: task.taskId });
        for (let i = 0; i < 5; i += 1) stream.append({ streamId: opened.streamId, type: 'log', data: { i } });
        const replay = stream.list({ streamId: opened.streamId, ownerId: OWNER, since: 2 });
        assert.deepStrictEqual(replay.map((event) => event.seq), [3, 4, 5]);
        assert.throws(() => stream.list({ streamId: opened.streamId, ownerId: OTHER }), (err) => err.code === 'EVENT_STREAM_NOT_FOUND');
        const forTask = stream.listForTask({ taskId: task.taskId, ownerId: OWNER, since: 4 });
        assert.deepStrictEqual(forTask.events.map((event) => event.seq), [5]);
    });

    test('3. secrets are redacted and oversized payloads bounded', () => {
        const payload = boundPayload({
            authorization: 'Bearer abc',
            nested: { apiKey: 'tls_sk_secret', text: `x${'y'.repeat(40000)}` },
            note: 'password=hunter2'
        });
        assert.strictEqual(payload.authorization, '[REDACTED]');
        assert.strictEqual(payload.nested.apiKey, '[REDACTED]');
        assert.ok(JSON.stringify(payload).length < 20000);
        assert.ok(!JSON.stringify(payload).includes('tls_sk_secret'));
        assert.ok(EVENT_TYPES.includes('permission.requested'));
    });

    test('4. unknown event types are rejected before writing', () => {
        const { task } = seed(ctx.db);
        const stream = new CanonicalEventStream({ db: ctx.db, logger: null });
        const opened = stream.open({ ownerId: OWNER, taskId: task.taskId });
        assert.throws(
            () => stream.append({ streamId: opened.streamId, type: 'made.up', data: {} }),
            (err) => err.code === 'EVENT_TYPE_INVALID'
        );
        const replay = stream.list({ streamId: opened.streamId, ownerId: OWNER });
        assert.strictEqual(replay.length, 0);
    });

    test('5. subscribers are bounded and failures do not break appends', () => {
        const { task } = seed(ctx.db);
        const stream = new CanonicalEventStream({ db: ctx.db, logger: null, maxSubscribers: 2 });
        const opened = stream.open({ ownerId: OWNER, taskId: task.taskId });
        const seen = [];
        const off = stream.subscribe(opened.streamId, (event) => seen.push(event.seq));
        stream.subscribe(opened.streamId, () => { throw new Error('bad subscriber'); });
        assert.throws(() => stream.subscribe(opened.streamId, () => {}), (err) => err.code === 'EVENT_SUBSCRIBER_LIMIT');
        stream.append({ streamId: opened.streamId, type: 'log', data: { ok: true } });
        assert.deepStrictEqual(seen, [1]);
        off();
        assert.strictEqual(stream.subscriberCount(opened.streamId), 1);
    });
});
