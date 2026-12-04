// P5 gateway: Discord/LINE shared core, authorization, idempotency, status,
// controls and transport isolation. No real Discord connection or model call.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const express = require('express');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { EntryDispatch } = require('../src/services/entry/entryDispatchService');
const { GatewayCore } = require('../src/services/gateway/gatewayCore');
const { StatusPublisher } = require('../src/services/gateway/statusPublisher');
const { buildTaskSnapshot } = require('../src/services/gateway/gatewayStatus');
const { MockDiscordTransport } = require('../src/services/gateway/discordAdapter');
const { createDiscordRouter } = require('../src/routes/discord');

const OWNER = 'owner_p5';
const PROJECT = 'proj_p5';
const WORKSPACE = 'ws_p5';
const CHANNEL = 'chan_p5';
const USER = 'user_p5';

function seedBinding(db, { platform = 'discord', guildId = 'guild_p5', channelId = CHANNEL, userId = USER, role = 'owner' } = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P5' });
        if (!repos.workspaces.getById(WORKSPACE)) {
            repos.workspaces.create({
                workspaceId: WORKSPACE, projectId: PROJECT, name: 'P5 workspace',
                rootPath: 'D:\\tmp\\p5', ownerId: OWNER
            });
        }
        const existing = repos.gatewayBindings.resolve({ platform, guildId, channelId, userId });
        if (existing) return existing;
        return repos.gatewayBindings.create({
            platform, guildId, channelId, userId, ownerId: OWNER,
            projectId: PROJECT, workspaceId: WORKSPACE, role
        });
    }, { db });
}

function seedTask(db, { status = 'pending', title = 'P5 task', metadata = {} } = {}) {
    seedBinding(db);
    return withUnitOfWork((repos) => repos.tasks.createRich({
        taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
        projectId: PROJECT, ownerId: OWNER, workspaceId: WORKSPACE,
        title, goal: title, status,
        metadata: { prompt: title, runtime: 'fake_runtime', ...metadata }
    }), { db });
}

function entryFor(db) {
    return new EntryDispatch({ db, env: { TASK_ENTRY_TASK: 'on', TASK_ENTRY_CHAT: 'on' }, logger: { error() {} } });
}

function coreFor(db, { entry = null, transport = null, now = () => Date.now(), proposals = null, watchIntervalMs = undefined } = {}) {
    return new GatewayCore({
        db,
        entry: entry || entryFor(db),
        transport,
        now,
        proposals,
        watchIntervalMs,
        logger: { error() {}, warn() {} }
    });
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function event(core, extra = {}) {
    return core.handleEvent({
        platform: 'discord', guildId: 'guild_p5',
        channelId: CHANNEL, userId: USER,
        messageId: `m_${crypto.randomBytes(6).toString('hex')}`,
        content: '/task create do the thing',
        ...extra
    });
}

test.describe('P5 gateway', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p5'); seedBinding(ctx.db); });
    test.afterEach(() => ctx.cleanup());

    test('1. a Discord message creates a Task through EntryDispatch and completes it', async () => {
        const transport = new MockDiscordTransport();
        const core = coreFor(ctx.db, { transport });
        const out = await event(core, { messageId: 'msg_create_1', dispatchWait: true });
        assert.strictEqual(out.ok, true);
        assert.ok(out.taskId.startsWith('task_'));
        const task = ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(out.taskId);
        assert.strictEqual(task.status, 'completed');
        assert.strictEqual(ctx.db.prepare("SELECT COUNT(*) c FROM task_events WHERE task_id=? AND event_type='gateway_task_created'").get(out.taskId).c, 1);
        assert.strictEqual(transport.sent.length, 1);
        const mapping = ctx.db.prepare('SELECT status_message_id FROM gateway_messages WHERE task_id = ?').get(out.taskId);
        assert.ok(mapping.status_message_id);
    });

    test('2. dispatch audit carries worker and model profile; no unverified load claim', async () => {
        const core = coreFor(ctx.db, { transport: new MockDiscordTransport() });
        const out = await event(core, { messageId: 'msg_create_2', dispatchWait: true });
        const snapshot = buildTaskSnapshot({ db: ctx.db, taskId: out.taskId, ownerId: OWNER });
        assert.ok(snapshot.workerId);
        assert.strictEqual(snapshot.modelProfile, 'fake:fake-model');
        assert.strictEqual(snapshot.dispatch.status, 'completed');
        assert.strictEqual(snapshot.resourceLease, null); // fake provider does not hold a model lease
    });

    test('3. status reports Task, Worker, Model Profile, Queue/lease and the no-inference disclaimer', async () => {
        const core = coreFor(ctx.db, { transport: new MockDiscordTransport() });
        const created = await event(core, { messageId: 'msg_create_3', dispatchWait: true });
        const out = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: USER,
            interactionId: 'int_status_1', command: `task status ${created.taskId}`
        });
        assert.strictEqual(out.ok, true);
        assert.match(out.content, /Task task_/);
        assert.match(out.content, /Worker：/);
        assert.match(out.content, /Model Profile：fake:fake-model/);
        assert.match(out.content, /資源租約：/);
        assert.match(out.content, /不表示已載入或已推論/);
    });

    test('4. failure, retry/escalation and error reasons are rendered from persisted rows', async () => {
        const task = seedTask(ctx.db, { status: 'failed' });
        const worker = entryFor(ctx.db).ensureDefaultWorker(OWNER);
        withUnitOfWork((repos) => {
            repos.workerDispatches.create({
                dispatchId: `dispatch_${crypto.randomBytes(12).toString('hex')}`,
                taskId: task.taskId, ownerId: OWNER,
                workerId: worker.workerId, workerVersion: worker.version,
                status: 'failed', modelProfile: 'fake:fake-model',
                provider: 'fake', model: 'fake-model',
                reason: { nextAction: 'escalate', reason: 'RUNTIME_FAILED' }
            });
        }, { db: ctx.db });
        ctx.db.prepare('UPDATE tasks SET error_summary = ?, result_summary = NULL WHERE task_id = ?').run('boom', task.taskId);
        const core = coreFor(ctx.db);
        const out = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: USER,
            interactionId: 'int_status_fail', command: `task status ${task.taskId}`
        });
        assert.match(out.content, /狀態：failed/);
        assert.match(out.content, /escalate/);
        assert.match(out.content, /錯誤：/);
    });

    test('5. pause keeps progress and resume re-dispatches; cancel and redispatch stay safe', async () => {
        const task = seedTask(ctx.db);
        const dispatched = [];
        const stubEntry = {
            dispatchTask: async (input) => { dispatched.push(input); return { status: 'scheduled', reason: null }; },
            _orchestratorInstance: () => ({ engine: { inFlight: new Map() } })
        };
        const core = coreFor(ctx.db, { entry: stubEntry });
        const paused = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: USER,
            interactionId: 'int_pause', command: `task pause ${task.taskId}`
        });
        assert.strictEqual(paused.ok, true);
        assert.strictEqual(ctx.db.prepare("SELECT COALESCE(json_extract(metadata_json,'$.workflowStatus'),status) s FROM tasks WHERE task_id=?").get(task.taskId).s, 'paused');
        const resumed = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: USER,
            interactionId: 'int_resume', command: `task resume ${task.taskId}`
        });
        assert.strictEqual(resumed.ok, true);
        assert.strictEqual(dispatched.length, 1);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id=?').get(task.taskId).status, 'running');

        const realCore = coreFor(ctx.db);
        const pending = seedTask(ctx.db);
        const cancelled = await realCore.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: USER,
            interactionId: 'int_cancel', command: `task cancel ${pending.taskId}`
        });
        assert.strictEqual(cancelled.ok, true);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id=?').get(pending.taskId).status, 'cancelled');

        const done = seedTask(ctx.db, { status: 'completed' });
        const redis = await realCore.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: USER,
            interactionId: 'int_redis', command: `task redispatch ${done.taskId}`
        });
        assert.strictEqual(redis.ok, true);
        assert.notStrictEqual(redis.taskId, done.taskId);
        const meta = JSON.parse(ctx.db.prepare('SELECT metadata_json FROM tasks WHERE task_id=?').get(redis.taskId).metadata_json);
        assert.strictEqual(meta.redispatchedFrom, done.taskId);
    });

    test('6. a repeated interaction id is idempotent and creates only one Task', async () => {
        const core = coreFor(ctx.db);
        const first = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: USER,
            interactionId: 'int_dupe_1', command: 'task create hello', dispatchWait: true
        });
        const second = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: USER,
            interactionId: 'int_dupe_1', command: 'task create hello', dispatchWait: true
        });
        assert.strictEqual(first.ok, true);
        assert.strictEqual(second.duplicate, true);
        assert.strictEqual(second.taskId, first.taskId);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1);
    });

    test('7. viewer can read but cannot pause; another channel is unauthorized', async () => {
        seedBinding(ctx.db, { userId: 'viewer_p5', role: 'viewer' });
        const core = coreFor(ctx.db);
        const task = seedTask(ctx.db);
        const read = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: 'viewer_p5',
            interactionId: 'int_view_read', command: `task status ${task.taskId}`
        });
        assert.strictEqual(read.ok, true);
        const control = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: 'viewer_p5',
            interactionId: 'int_view_pause', command: `task pause ${task.taskId}`
        });
        assert.strictEqual(control.ok, false);
        assert.strictEqual(control.code, 'GATEWAY_FORBIDDEN');
        const foreign = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: 'other_channel', userId: USER,
            interactionId: 'int_foreign', command: 'task list'
        });
        assert.strictEqual(foreign.ok, false);
        assert.strictEqual(foreign.code, 'GATEWAY_UNAUTHORIZED');
    });

    test('8. unknown user on a bound channel is denied unless the binding is a wildcard', async () => {
        const core = coreFor(ctx.db);
        const denied = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: 'stranger',
            interactionId: 'int_stranger', command: 'task list'
        });
        assert.strictEqual(denied.code, 'GATEWAY_UNAUTHORIZED');
        seedBinding(ctx.db, { channelId: 'chan_wild', userId: '*' });
        const allowed = await core.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: 'chan_wild', userId: 'stranger',
            interactionId: 'int_wild', command: 'task list'
        });
        assert.strictEqual(allowed.ok, true);
    });

    test('9. a restarted GatewayCore can still answer from persisted state and message mapping', async () => {
        const transport = new MockDiscordTransport();
        const firstCore = coreFor(ctx.db, { transport });
        const created = await event(firstCore, { messageId: 'msg_restart', dispatchWait: true });
        const restarted = coreFor(ctx.db, { transport });
        const out = await restarted.handleEvent({
            platform: 'discord', guildId: 'guild_p5', channelId: CHANNEL, userId: USER,
            interactionId: 'int_after_restart', command: `task status ${created.taskId}`
        });
        assert.strictEqual(out.ok, true);
        assert.match(out.content, new RegExp(created.taskId));
        const mapping = ctx.db.prepare('SELECT status_message_id FROM gateway_messages WHERE task_id=?').get(created.taskId);
        assert.ok(mapping.status_message_id);
    });

    test('10. LINE uses the same core and binding model without changing its route', async () => {
        seedBinding(ctx.db, { platform: 'line', guildId: '', channelId: 'line_chan', userId: 'line_user' });
        const core = coreFor(ctx.db);
        const out = await core.handleEvent({
            platform: 'line', guildId: '', channelId: 'line_chan', userId: 'line_user',
            messageId: 'line_msg_1', content: '/task create line task', dispatchWait: true
        });
        assert.strictEqual(out.ok, true);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id=?').get(out.taskId).status, 'completed');
        const lineEvents = ctx.db.prepare('SELECT COUNT(*) c FROM gateway_interactions WHERE platform = ?').get('line').c;
        assert.strictEqual(lineEvents, 1);
    });

    test('11. a transport failure never interrupts Task execution', async () => {
        const core = coreFor(ctx.db, { transport: new MockDiscordTransport({ failSends: true }) });
        const out = await event(core, { messageId: 'msg_transport_fail', dispatchWait: true });
        assert.strictEqual(out.ok, true);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id=?').get(out.taskId).status, 'completed');
    });

    test('12. status publishing throttles edits and reuses one message', async () => {
        const transport = new MockDiscordTransport();
        let now = 1000;
        const publisher = new StatusPublisher({ transport, throttleMs: 3000, now: () => now });
        const mapping = { statusMessageId: null };
        const first = await publisher.publish({ channelId: CHANNEL, taskId: 'task_x', content: 'one', mapping });
        assert.strictEqual(first.sent, true);
        const second = await publisher.publish({
            channelId: CHANNEL, taskId: 'task_x', content: 'two',
            mapping: { statusMessageId: first.messageId }
        });
        assert.strictEqual(second.skipped, true);
        now += 4000;
        const third = await publisher.publish({
            channelId: CHANNEL, taskId: 'task_x', content: 'three',
            mapping: { statusMessageId: first.messageId }
        });
        assert.strictEqual(third.edited, true);
        assert.strictEqual(transport.sent.length, 1);
        assert.strictEqual(transport.edited.length, 1);
    });

    test('13. a long Task refreshes its status message asynchronously without blocking', async () => {
        const transport = new MockDiscordTransport();
        const core = coreFor(ctx.db, { transport, watchIntervalMs: 20 });
        const out = await event(core, { messageId: 'msg_watch_1' });
        assert.strictEqual(out.ok, true);
        let task = null;
        for (let i = 0; i < 100; i += 1) {
            task = ctx.db.prepare('SELECT status FROM tasks WHERE task_id=?').get(out.taskId);
            if (task && task.status === 'completed') break;
            await sleep(20);
        }
        assert.strictEqual(task.status, 'completed');
        assert.ok(transport.sent.length >= 1);
        for (let i = 0; i < 100 && transport.edited.length === 0; i += 1) await sleep(20);
        assert.ok(transport.edited.length >= 1, 'terminal status must be edited back to the same message');
        assert.match(transport.edited[transport.edited.length - 1].content, /completed/);
    });

    test('14. the Discord route fails closed without a public key and verifies signed PINGs', async () => {
        const app = express();
        app.use('/api/discord', createDiscordRouter({ publicKey: '' }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        const port = server.address().port;
        try {
            const res = await fetch(`http://127.0.0.1:${port}/api/discord/interactions`, {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ type: 1 })
            });
            assert.strictEqual(res.status, 503);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }

        const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
        const pem = publicKey.export({ type: 'spki', format: 'pem' });
        const signedApp = express();
        signedApp.use('/api/discord', createDiscordRouter({ core: coreFor(ctx.db), publicKey: pem }));
        const signedServer = signedApp.listen(0, '127.0.0.1');
        await new Promise((resolve) => signedServer.once('listening', resolve));
        const signedPort = signedServer.address().port;
        try {
            const body = JSON.stringify({ type: 1 });
            const timestamp = String(Math.floor(Date.now() / 1000));
            const signature = crypto.sign(null, Buffer.from(timestamp + body), privateKey).toString('hex');
            const ok = await fetch(`http://127.0.0.1:${signedPort}/api/discord/interactions`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-signature-ed25519': signature,
                    'x-signature-timestamp': timestamp
                },
                body
            });
            assert.strictEqual(ok.status, 200);
            assert.deepStrictEqual(await ok.json(), { type: 1 });
            const bad = await fetch(`http://127.0.0.1:${signedPort}/api/discord/interactions`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-signature-ed25519': '00',
                    'x-signature-timestamp': timestamp
                },
                body
            });
            assert.strictEqual(bad.status, 401);
        } finally {
            await new Promise((resolve) => signedServer.close(resolve));
        }
    });
});
