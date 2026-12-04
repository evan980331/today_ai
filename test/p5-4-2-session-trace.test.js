// P5.4.2: Gateway Session -> Interaction -> Task -> Run -> Engine Session,
// inbound message mapping, outbound delivery tracking and worker-version trace.
// Fake runtime only; no Discord network and no model inference.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { EntryDispatch } = require('../src/services/entry/entryDispatchService');
const { GatewayCore } = require('../src/services/gateway/gatewayCore');
const { DiscordGateway } = require('../src/services/gateway/discordGateway');
const { MockDiscordTransport } = require('../src/services/gateway/discordAdapter');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { WorkerOrchestrator } = require('../src/services/worker/workerOrchestrator');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');

const OWNER = 'owner_p542';
const USER = 'user_p542';
const GUILD = 'guild_p542';
const CHANNEL = 'chan_p542';

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function seed(db, {
    ownerId = OWNER, projectId = 'proj_p542', workspaceId = 'ws_p542',
    channelId = CHANNEL, userId = USER, role = 'owner'
} = {}) {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'todayai-p542-ws-'));
    withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId, name: projectId });
        if (!repos.workspaces.getById(workspaceId)) {
            repos.workspaces.create({
                workspaceId, projectId, name: workspaceId, rootPath, ownerId
            });
        }
        if (!repos.gatewayBindings.resolve({ platform: 'discord', guildId: GUILD, channelId, userId })) {
            repos.gatewayBindings.create({
                platform: 'discord', guildId: GUILD, channelId, userId, ownerId,
                projectId, workspaceId, role
            });
        }
    }, { db });
    return { ownerId, projectId, workspaceId, channelId, userId, rootPath };
}

function entryFor(db) {
    return new EntryDispatch({
        db,
        env: { TASK_ENTRY_CHAT: 'on', TASK_ENTRY_TASK: 'on' },
        logger: { error() {}, warn() {} }
    });
}

function coreFor(db, { entry = null, transport = null } = {}) {
    return new GatewayCore({
        db,
        entry: entry || entryFor(db),
        transport,
        logger: { error() {}, warn() {} }
    });
}

function scope(seedData) {
    return {
        platform: 'discord', guildId: GUILD,
        channelId: seedData.channelId, userId: seedData.userId
    };
}

function interaction(db, messageId, channelId = CHANNEL) {
    return withUnitOfWork((repos) => repos.gatewayInteractions.get(
        `discord:message:${channelId}:${messageId}`
    ), { db });
}

function sourceMapping(db, messageId, channelId = CHANNEL) {
    return withUnitOfWork((repos) => repos.gatewayMessages.get(channelId, messageId), { db });
}

function taskRun(db, taskId) {
    return db.prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY attempt_number ASC').all(taskId);
}

function engineSessionsForRun(db, runId) {
    return withUnitOfWork((repos) => repos.sessions.getSessionsForRun(runId), { db });
}

class MockWebSocket {
    static instances = [];
    constructor() {
        this.sent = [];
        this.onopen = null;
        this.onmessage = null;
        this.onclose = null;
        this.onerror = null;
        MockWebSocket.instances.push(this);
        setImmediate(() => { if (this.onopen) this.onopen({}); });
    }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { if (this.onclose) this.onclose({ code: 1000 }); }
    emit(payload) { if (this.onmessage) this.onmessage({ data: JSON.stringify(payload) }); }
}

test.describe('P5.4.2 Gateway/Engine session and message trace', () => {
    let ctx;
    test.beforeEach(() => {
        ctx = makeTempDb('p542');
        MockWebSocket.instances = [];
    });
    test.afterEach(() => ctx.cleanup());

    test('A. one Chat links Gateway Session, interaction, message mapping, Task, Run and Engine Session', async () => {
        const seeded = seed(ctx.db);
        const core = coreFor(ctx.db);
        const out = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'msg_p542_a', content: 'hello A'
        });
        assert.strictEqual(out.ok, true);
        assert.strictEqual(out.chat, true);
        assert.ok(out.taskId.startsWith('task_'));

        const gatewaySession = withUnitOfWork((repos) => repos.gatewaySessions.get(scope(seeded)), { db: ctx.db });
        assert.ok(gatewaySession);
        assert.strictEqual(out.gatewaySessionKey, gatewaySession.sessionKey);
        assert.strictEqual(gatewaySession.projectId, seeded.projectId);
        assert.strictEqual(gatewaySession.workspaceId, seeded.workspaceId);

        const event = interaction(ctx.db, 'msg_p542_a');
        assert.strictEqual(event.status, 'completed');
        assert.strictEqual(event.taskId, out.taskId);
        assert.strictEqual(event.gatewaySessionKey, gatewaySession.sessionKey);

        const mapping = sourceMapping(ctx.db, 'msg_p542_a');
        assert.ok(mapping);
        assert.strictEqual(mapping.taskId, out.taskId);
        assert.strictEqual(mapping.gatewaySessionKey, gatewaySession.sessionKey);
        assert.strictEqual(mapping.eventKey, event.eventKey);

        const run = taskRun(ctx.db, out.taskId);
        assert.strictEqual(run.length, 1);
        assert.strictEqual(run[0].status, 'completed');
        assert.strictEqual(run[0].attempt_number, 1);
        assert.strictEqual(run[0].failure_reason, null);

        const sessions = engineSessionsForRun(ctx.db, run[0].run_id);
        assert.strictEqual(sessions.length, 1);
        assert.strictEqual(sessions[0].status, 'completed');
        assert.notStrictEqual(sessions[0].sessionId, gatewaySession.sessionId,
            'Gateway Session and Engine Session must not be conflated');
        assert.strictEqual(sessions[0].projectId, seeded.projectId);
        assert.strictEqual(sessions[0].workspaceId, seeded.workspaceId);

        const trace = withUnitOfWork((repos) => repos.gatewaySessions.listTasks(gatewaySession.sessionKey), { db: ctx.db });
        assert.strictEqual(trace.tasks.length, 1);
        assert.strictEqual(trace.tasks[0].taskId, out.taskId);
        assert.strictEqual(trace.tasks[0].runs[0].sessions[0].sessionId, sessions[0].sessionId);

        const task = withUnitOfWork((repos) => repos.tasks.getByOwner(out.taskId, OWNER), { db: ctx.db });
        assert.strictEqual(task.metadata.gateway.sessionKey, gatewaySession.sessionKey);
        assert.strictEqual(task.metadata.gateway.eventKey, event.eventKey);
    });

    test('B. a second Chat reuses the Gateway Session but creates distinct Task/Run/Engine Session', async () => {
        const seeded = seed(ctx.db);
        const core = coreFor(ctx.db);
        const first = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'msg_p542_b1', content: 'first conversation'
        });
        const second = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'msg_p542_b2', content: 'second conversation'
        });
        assert.strictEqual(first.ok, true);
        assert.strictEqual(second.ok, true);
        assert.strictEqual(first.gatewaySessionKey, second.gatewaySessionKey);
        assert.notStrictEqual(first.taskId, second.taskId);

        const gatewaySessions = ctx.db.prepare('SELECT * FROM gateway_sessions').all();
        assert.strictEqual(gatewaySessions.length, 1);
        const sessionKey = gatewaySessions[0].session_key;
        const trace = withUnitOfWork((repos) => repos.gatewaySessions.listTasks(sessionKey), { db: ctx.db });
        assert.strictEqual(trace.tasks.length, 2);
        assert.deepStrictEqual(trace.tasks.map((item) => item.taskId).sort(), [first.taskId, second.taskId].sort());

        const runs = ctx.db.prepare('SELECT run_id, task_id FROM task_runs ORDER BY created_at ASC').all();
        assert.strictEqual(runs.length, 2);
        assert.notStrictEqual(runs[0].run_id, runs[1].run_id);
        const engineOne = engineSessionsForRun(ctx.db, runs[0].run_id)[0];
        const engineTwo = engineSessionsForRun(ctx.db, runs[1].run_id)[0];
        assert.notStrictEqual(engineOne.sessionId, engineTwo.sessionId);
        assert.strictEqual(sourceMapping(ctx.db, 'msg_p542_b1').taskId, first.taskId);
        assert.strictEqual(sourceMapping(ctx.db, 'msg_p542_b2').taskId, second.taskId);
        assert.strictEqual(sourceMapping(ctx.db, 'msg_p542_b1').taskId === sourceMapping(ctx.db, 'msg_p542_b2').taskId, false);
        assert.strictEqual(engineOne.projectId, seeded.projectId);
        assert.strictEqual(engineTwo.projectId, seeded.projectId);
    });

    test('C. a failed dispatch records a failed interaction without orphan Task/Run/Session', async () => {
        seed(ctx.db);
        const failingEntry = {
            dispatchChat: async () => {
                const error = new Error('mock dispatch failure');
                error.code = 'MOCK_DISPATCH_FAILED';
                throw error;
            }
        };
        const core = coreFor(ctx.db, { entry: failingEntry });
        const out = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'msg_p542_fail', content: 'fail before task'
        });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'MOCK_DISPATCH_FAILED');
        const event = interaction(ctx.db, 'msg_p542_fail');
        assert.strictEqual(event.status, 'failed');
        assert.strictEqual(event.taskId, null);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM sessions').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_sessions').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_messages').get().c, 0);
    });

    test('C2. an execution failure after Task creation remains linked to its Run/Session and does not hide the Task', async () => {
        seed(ctx.db);
        const workers = new WorkerRegistry({ db: ctx.db });
        const engine = new TaskExecutionEngine({
            db: ctx.db,
            workerId: 'worker_p542_failure',
            retryBackoffMs: 0,
            runtimes: new RuntimeRegistry([createFakeRuntime({
                handler: async () => ({
                    outcome: 'failed',
                    error: { code: 'RUNTIME_FAILED', message: 'fake failure', retryable: false }
                })
            })])
        });
        const orchestrator = new WorkerOrchestrator({
            db: ctx.db, workers, engine, logger: { error() {}, warn() {} }
        });
        const entry = new EntryDispatch({
            db: ctx.db, workers, orchestrator,
            env: { TASK_ENTRY_CHAT: 'on', TASK_ENTRY_TASK: 'on' },
            logger: { error() {}, warn() {} }
        });
        const core = coreFor(ctx.db, { entry });
        const out = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'msg_p542_fail_after_task', content: 'fail after task creation'
        });
        assert.strictEqual(out.ok, false);
        assert.ok(out.taskId, 'the created Task must not be hidden by a failed entry response');
        const event = interaction(ctx.db, 'msg_p542_fail_after_task');
        assert.strictEqual(event.status, 'failed');
        assert.strictEqual(event.taskId, out.taskId);
        const mapping = sourceMapping(ctx.db, 'msg_p542_fail_after_task');
        assert.ok(mapping);
        assert.strictEqual(mapping.taskId, out.taskId);
        const task = withUnitOfWork((repos) => repos.tasks.getByOwner(out.taskId, OWNER), { db: ctx.db });
        assert.strictEqual(task.status, 'failed');
        const runs = taskRun(ctx.db, out.taskId);
        assert.strictEqual(runs.length, 1);
        assert.strictEqual(runs[0].status, 'failed');
        const sessions = engineSessionsForRun(ctx.db, runs[0].run_id);
        assert.strictEqual(sessions.length, 1);
        assert.strictEqual(sessions[0].status, 'failed');
    });

    test('D. a redelivered Discord message is idempotent and creates one Task', async () => {
        seed(ctx.db);
        const core = coreFor(ctx.db);
        const first = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'msg_p542_duplicate', content: 'same event'
        });
        const second = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'msg_p542_duplicate', content: 'same event'
        });
        assert.strictEqual(first.ok, true);
        assert.strictEqual(second.duplicate, true);
        assert.strictEqual(second.taskId, first.taskId);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs').get().c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_interactions').get().c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_messages').get().c, 1);
        assert.strictEqual(interaction(ctx.db, 'msg_p542_duplicate').status, 'duplicate');
    });

    test('E. two Project/Workspace bindings never share Gateway Session or execution records', async () => {
        const a = seed(ctx.db);
        const b = seed(ctx.db, {
            ownerId: 'owner_p542_b', projectId: 'proj_p542_b', workspaceId: 'ws_p542_b',
            channelId: 'chan_p542_b', userId: 'user_p542_b'
        });
        const core = coreFor(ctx.db);
        const first = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: a.channelId, userId: a.userId,
            messageId: 'msg_p542_iso_a', content: 'project A'
        });
        const second = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: b.channelId, userId: b.userId,
            messageId: 'msg_p542_iso_b', content: 'project B'
        });
        assert.strictEqual(first.ok, true);
        assert.strictEqual(second.ok, true);
        assert.notStrictEqual(first.gatewaySessionKey, second.gatewaySessionKey);
        const sessionA = withUnitOfWork((repos) => repos.gatewaySessions.findByKey(first.gatewaySessionKey), { db: ctx.db });
        const sessionB = withUnitOfWork((repos) => repos.gatewaySessions.findByKey(second.gatewaySessionKey), { db: ctx.db });
        assert.strictEqual(sessionA.projectId, a.projectId);
        assert.strictEqual(sessionB.projectId, b.projectId);
        const taskA = withUnitOfWork((repos) => repos.tasks.getByOwner(first.taskId, a.ownerId), { db: ctx.db });
        const taskB = withUnitOfWork((repos) => repos.tasks.getByOwner(second.taskId, b.ownerId), { db: ctx.db });
        assert.strictEqual(taskA.projectId, a.projectId);
        assert.strictEqual(taskB.projectId, b.projectId);
        const traceA = withUnitOfWork((repos) => repos.gatewaySessions.listTasks(first.gatewaySessionKey), { db: ctx.db });
        const traceB = withUnitOfWork((repos) => repos.gatewaySessions.listTasks(second.gatewaySessionKey), { db: ctx.db });
        assert.deepStrictEqual(traceA.tasks.map((item) => item.taskId), [first.taskId]);
        assert.deepStrictEqual(traceB.tasks.map((item) => item.taskId), [second.taskId]);
    });

    test('F. dispatch snapshot is the immutable Worker Version authority; TaskRun does not fabricate a version id', async () => {
        seed(ctx.db);
        const core = coreFor(ctx.db);
        const out = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'msg_p542_version', content: 'version trace'
        });
        assert.strictEqual(out.ok, true);
        const run = taskRun(ctx.db, out.taskId)[0];
        const dispatch = ctx.db.prepare('SELECT * FROM worker_dispatches WHERE task_id = ? ORDER BY created_at DESC LIMIT 1').get(out.taskId);
        assert.ok(dispatch);
        const worker = ctx.db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(dispatch.worker_id);
        assert.ok(worker);
        assert.strictEqual(dispatch.worker_version, worker.current_version);
        assert.strictEqual(run.worker_id, dispatch.worker_id);
        assert.strictEqual(run.worker_version_id, null, 'TaskRun must not invent an unresolvable version id');
        const snapshot = withUnitOfWork((repos) => repos.workers.getVersion(dispatch.worker_id, dispatch.worker_version), { db: ctx.db });
        assert.ok(snapshot, 'dispatch version must resolve to an immutable worker_versions snapshot');
        assert.strictEqual(snapshot.snapshot.workerId, dispatch.worker_id);
        assert.strictEqual(snapshot.snapshot.version, dispatch.worker_version);
    });

    test('G. SQLite integrity and logical trace audits are clean after Chat execution', async () => {
        seed(ctx.db);
        const core = coreFor(ctx.db);
        const out = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'msg_p542_integrity', content: 'integrity check'
        });
        assert.strictEqual(out.ok, true);
        assert.strictEqual(ctx.db.pragma('integrity_check', { simple: true }), 'ok');
        assert.deepStrictEqual(ctx.db.pragma('foreign_key_check'), []);

        const checks = {
            interaction_task_missing: ctx.db.prepare(`
                SELECT COUNT(*) c FROM gateway_interactions gi
                LEFT JOIN tasks t ON t.task_id = gi.task_id
                WHERE gi.task_id IS NOT NULL AND t.task_id IS NULL
            `).get().c,
            message_task_missing: ctx.db.prepare(`
                SELECT COUNT(*) c FROM gateway_messages gm
                LEFT JOIN tasks t ON t.task_id = gm.task_id
                WHERE t.task_id IS NULL
            `).get().c,
            message_event_missing: ctx.db.prepare(`
                SELECT COUNT(*) c FROM gateway_messages gm
                LEFT JOIN gateway_interactions gi ON gi.event_key = gm.event_key
                WHERE gm.event_key IS NOT NULL AND gi.event_key IS NULL
            `).get().c,
            run_task_missing: ctx.db.prepare(`
                SELECT COUNT(*) c FROM task_runs r LEFT JOIN tasks t ON t.task_id = r.task_id
                WHERE t.task_id IS NULL
            `).get().c,
            run_session_missing: ctx.db.prepare(`
                SELECT COUNT(*) c FROM task_runs r
                LEFT JOIN task_run_sessions trs ON trs.run_id = r.run_id
                LEFT JOIN sessions s ON s.session_id = trs.session_id
                WHERE s.session_id IS NULL
            `).get().c,
            gateway_session_trace_missing: ctx.db.prepare(`
                SELECT COUNT(*) c FROM gateway_sessions gs
                WHERE NOT EXISTS (
                    SELECT 1 FROM gateway_interactions gi
                    JOIN tasks t ON t.task_id = gi.task_id
                    JOIN task_runs r ON r.task_id = t.task_id
                    JOIN task_run_sessions trs ON trs.run_id = r.run_id
                    JOIN sessions s ON s.session_id = trs.session_id
                    WHERE gi.gateway_session_key = gs.session_key
                )
            `).get().c
        };
        assert.deepStrictEqual(checks, {
            interaction_task_missing: 0,
            message_task_missing: 0,
            message_event_missing: 0,
            run_task_missing: 0,
            run_session_missing: 0,
            gateway_session_trace_missing: 0
        });
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_message_deliveries').get().c, 0);
    });

    test('H. outgoing WebSocket replies and send failures persist delivery status', async () => {
        seed(ctx.db);
        const transport = new MockDiscordTransport();
        const gateway = new DiscordGateway({
            token: 'mock-token', core: coreFor(ctx.db, { transport }), transport,
            WebSocketImpl: MockWebSocket, reconnectBaseMs: 1, reconnectMaxMs: 2,
            random: () => 0, logger: { warn() {}, error() {} }
        });
        await gateway.start();
        const socket = MockWebSocket.instances[0];
        socket.emit({ op: 10, d: { heartbeat_interval: 60000 } });
        socket.emit({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess_p542', user: { id: 'bot_p542' } } });
        socket.emit({
            op: 0, s: 2, t: 'MESSAGE_CREATE',
            d: {
                id: 'msg_p542_ws', channel_id: CHANNEL, guild_id: GUILD,
                content: 'websocket reply', author: { id: USER, bot: false }
            }
        });
        await sleep(120);
        const sent = ctx.db.prepare(`
            SELECT * FROM gateway_message_deliveries WHERE event_key = ? AND message_kind = 'reply'
        `).get(`discord:message:${CHANNEL}:msg_p542_ws`);
        assert.ok(sent);
        assert.strictEqual(sent.send_status, 'sent');
        assert.ok(sent.discord_message_id);
        assert.ok(sent.gateway_session_key);
        assert.ok(sent.task_id);

        transport.failSends = true;
        socket.emit({
            op: 0, s: 3, t: 'MESSAGE_CREATE',
            d: {
                id: 'msg_p542_ws_fail', channel_id: CHANNEL, guild_id: GUILD,
                content: 'websocket failed reply', author: { id: USER, bot: false }
            }
        });
        await sleep(120);
        const failed = ctx.db.prepare(`
            SELECT * FROM gateway_message_deliveries WHERE event_key = ? AND message_kind = 'reply'
        `).get(`discord:message:${CHANNEL}:msg_p542_ws_fail`);
        assert.ok(failed);
        assert.strictEqual(failed.send_status, 'failed');
        assert.match(failed.failure_reason, /mock transport unavailable/);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 2);
        await gateway.stop();
    });
});