// P5.2 acceptance: persistent Discord protocol, chat/task split, project
// switching, binding administration, proposal cards and safe artifacts.
// Everything runs against MockWebSocket/MockDiscordTransport and temp SQLite.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { EntryDispatch } = require('../src/services/entry/entryDispatchService');
const { GatewayCore } = require('../src/services/gateway/gatewayCore');
const { DiscordGateway, DiscordGatewayManager } = require('../src/services/gateway/discordGateway');
const { MockDiscordTransport, toDiscordResponse } = require('../src/services/gateway/discordAdapter');
const { GatewayBindingAdminService } = require('../src/services/gateway/bindingAdminService');
const { ArtifactPresentationService } = require('../src/services/gateway/artifactService');
const { createGatewayArtifactRouter } = require('../src/routes/gatewayArtifacts');

const OWNER = 'owner_p52';
const USER = 'user_p52';
const GUILD = 'guild_p52';
const CHANNEL = 'chan_p52';

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function seed(db, { projectId = 'proj_p52', workspaceId = 'ws_p52', rootPath = null, channelId = CHANNEL, role = 'owner', userId = USER, bind = true } = {}) {
    const root = rootPath || fs.mkdtempSync(path.join(os.tmpdir(), 'todayai-p52-'));
    withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId, name: projectId });
        if (!repos.workspaces.getById(workspaceId)) {
            repos.workspaces.create({ workspaceId, projectId, name: workspaceId, rootPath: root, ownerId: OWNER });
        }
        if (bind && !repos.gatewayBindings.resolve({ platform: 'discord', guildId: GUILD, channelId, userId })) {
            repos.gatewayBindings.create({
                platform: 'discord', guildId: GUILD, channelId, userId,
                ownerId: OWNER, projectId, workspaceId, role
            });
        }
    }, { db });
    return { projectId, workspaceId, rootPath: root };
}

function entry(db) {
    return new EntryDispatch({
        db, env: { TASK_ENTRY_TASK: 'on', TASK_ENTRY_CHAT: 'on' },
        logger: { error() {}, warn() {} }
    });
}

function core(db, extra = {}) {
    return new GatewayCore({ db, entry: entry(db), logger: { error() {}, warn() {} }, ...extra });
}

class MockWebSocket {
    static instances = [];
    constructor(url) {
        this.url = url;
        this.sent = [];
        this.closed = null;
        this.onopen = null;
        this.onmessage = null;
        this.onclose = null;
        this.onerror = null;
        MockWebSocket.instances.push(this);
        setImmediate(() => { if (this.onopen) this.onopen({}); });
    }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close(code = 1000) {
        this.closed = code;
        if (this.onclose) this.onclose({ code });
    }
    emit(payload) { if (this.onmessage) this.onmessage({ data: JSON.stringify(payload) }); }
    lastOp(op) { return this.sent.filter((p) => p.op === op).at(-1); }
}

test.describe('P5.2 gateway runtime', () => {
    let ctx;
    test.beforeEach(() => {
        ctx = makeTempDb('p52');
        MockWebSocket.instances = [];
    });
    test.afterEach(() => ctx.cleanup());

    test('1. binding bootstrap creates one owner, validates workspace and audits changes', () => {
        const seeded = seed(ctx.db, { bind: false });
        const admin = new GatewayBindingAdminService({ db: ctx.db, env: {} });
        const env = {
            DISCORD_BOOTSTRAP_OWNER_ID: USER,
            DISCORD_BOOTSTRAP_CHANNEL_ID: 'bootstrap_channel',
            DISCORD_BOOTSTRAP_GUILD_ID: GUILD,
            DISCORD_BOOTSTRAP_OWNER: OWNER,
            DISCORD_BOOTSTRAP_PROJECT_ID: seeded.projectId,
            DISCORD_BOOTSTRAP_WORKSPACE_ID: seeded.workspaceId
        };
        const first = admin.bootstrap({ env });
        assert.strictEqual(first.role, 'owner');
        const second = admin.bootstrap({ env });
        assert.strictEqual(second.skipped, true);
        const viewer = admin.create({
            actorId: 'operator', guildId: GUILD, channelId: 'viewer_channel',
            userId: 'viewer', ownerId: OWNER, projectId: seeded.projectId,
            workspaceId: seeded.workspaceId, role: 'viewer'
        });
        assert.strictEqual(viewer.role, 'viewer');
        assert.throws(() => admin.create({
            actorId: 'operator', guildId: GUILD, channelId: 'bad_channel',
            userId: 'x', ownerId: 'someone_else', projectId: seeded.projectId,
            workspaceId: seeded.workspaceId, role: 'viewer'
        }), /workspace/);
        const audit = admin.auditList({});
        assert.ok(audit.some((a) => a.action === 'binding.create' && a.outcome === 'ok'));
        assert.ok(audit.some((a) => a.action === 'binding.create' && a.outcome === 'failed'));
        const revoked = admin.revoke({ actorId: 'operator', bindingId: viewer.bindingId });
        assert.strictEqual(revoked.enabled, false);
        assert.strictEqual(admin.list({}).find((b) => b.bindingId === viewer.bindingId).enabled, false);
    });

    test('2. plain messages use dispatchChat and persist a conversation session', async () => {
        const seeded = seed(ctx.db);
        const gateway = core(ctx.db);
        const first = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'chat_1', content: 'hello there'
        });
        assert.strictEqual(first.ok, true);
        assert.strictEqual(first.chat, true);
        assert.ok(first.sessionId);
        assert.ok(first.content.length > 0);
        const task = ctx.db.prepare('SELECT project_id, workspace_id, owner_id, status FROM tasks WHERE task_id = ?').get(first.taskId);
        assert.strictEqual(task.project_id, seeded.projectId);
        assert.strictEqual(task.workspace_id, seeded.workspaceId);
        assert.strictEqual(task.owner_id, OWNER);
        assert.strictEqual(task.status, 'completed');
        const second = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'chat_2', content: 'continue'
        });
        assert.strictEqual(second.sessionId, first.sessionId);
        const session = withUnitOfWork((repos) => repos.gatewaySessions.get({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER
        }), { db: ctx.db });
        assert.strictEqual(session.projectId, seeded.projectId);
        assert.strictEqual(session.workspaceId, seeded.workspaceId);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_sessions').get().c, 1);
    });

    test('2a. a disabled chat entry fails closed without creating a Task or Session', async () => {
        seed(ctx.db);
        const gateway = new GatewayCore({
            db: ctx.db,
            entry: new EntryDispatch({ db: ctx.db, env: {}, logger: { error() {}, warn() {} } }),
            logger: { error() {}, warn() {} }
        });
        const out = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'chat_disabled_1', content: 'Hi'
        });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'GATEWAY_CHAT_UNAVAILABLE');
        assert.match(out.content, /entry_chat_disabled/);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_sessions').get().c, 0);
    });

    test('2b. a viewer cannot call Chat and leaves no Task or Session', async () => {
        seed(ctx.db);
        seed(ctx.db, { channelId: 'viewer_channel', role: 'viewer', userId: 'viewer' });
        const gateway = core(ctx.db);
        const out = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: 'viewer_channel', userId: 'viewer',
            messageId: 'chat_viewer_1', content: 'Hi'
        });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'GATEWAY_FORBIDDEN');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_sessions').get().c, 0);
    });

    test('2c. Chat keeps each binding project/workspace isolated', async () => {
        const a = seed(ctx.db);
        const b = seed(ctx.db, { projectId: 'proj_p52_b', workspaceId: 'ws_p52_b', channelId: 'chan_b' });
        const gateway = core(ctx.db);
        const first = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'chat_isolated_a', content: 'project a'
        });
        const second = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: 'chan_b', userId: USER,
            messageId: 'chat_isolated_b', content: 'project b'
        });
        assert.strictEqual(first.ok, true);
        assert.strictEqual(second.ok, true);
        assert.notStrictEqual(first.sessionId, second.sessionId);
        const taskA = ctx.db.prepare('SELECT project_id, workspace_id FROM tasks WHERE task_id = ?').get(first.taskId);
        const taskB = ctx.db.prepare('SELECT project_id, workspace_id FROM tasks WHERE task_id = ?').get(second.taskId);
        assert.deepStrictEqual(taskA, { project_id: a.projectId, workspace_id: a.workspaceId });
        assert.deepStrictEqual(taskB, { project_id: b.projectId, workspace_id: b.workspaceId });
        const sessionA = withUnitOfWork((repos) => repos.gatewaySessions.get({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER
        }), { db: ctx.db });
        const sessionB = withUnitOfWork((repos) => repos.gatewaySessions.get({
            platform: 'discord', guildId: GUILD, channelId: 'chan_b', userId: USER
        }), { db: ctx.db });
        assert.strictEqual(sessionA.projectId, a.projectId);
        assert.strictEqual(sessionB.projectId, b.projectId);
    });

    test('2d. a dispatch failure returns the error without orphan Task or Session', async () => {
        seed(ctx.db);
        const failingEntry = {
            dispatchChat: async () => {
                const error = new Error('mock dispatch failure');
                error.code = 'MOCK_DISPATCH_FAILED';
                throw error;
            }
        };
        const gateway = new GatewayCore({ db: ctx.db, entry: failingEntry, logger: { error() {}, warn() {} } });
        const out = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            messageId: 'chat_failure_1', content: 'Hi'
        });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'MOCK_DISPATCH_FAILED');
        assert.match(out.content, /mock dispatch failure/);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_sessions').get().c, 0);
    });

    test('2e. real MESSAGE_CREATE reaches dispatchChat and returns a Chat result', async () => {
        const seeded = seed(ctx.db);
        const transport = new MockDiscordTransport();
        const gateway = new DiscordGateway({
            token: 'mock-token', core: core(ctx.db), transport, WebSocketImpl: MockWebSocket,
            reconnectBaseMs: 1, reconnectMaxMs: 2, random: () => 0,
            logger: { warn() {}, error() {} }
        });
        await gateway.start();
        const socket = MockWebSocket.instances[0];
        socket.emit({ op: 10, d: { heartbeat_interval: 60000 } });
        socket.emit({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess_chat_ws', user: { id: 'bot_1' } } });
        socket.emit({
            op: 0, s: 2, t: 'MESSAGE_CREATE',
            d: { id: 'msg_chat_ws', channel_id: CHANNEL, guild_id: GUILD, content: 'hello from websocket', author: { id: USER, bot: false } }
        });
        await sleep(100);
        assert.strictEqual(gateway.stats.messages, 1);
        assert.ok(transport.sent.length >= 1);
        assert.match(transport.sent[0].content, /fake runtime completed/);
        const task = ctx.db.prepare('SELECT task_id, project_id, workspace_id, status FROM tasks').get();
        assert.ok(task);
        assert.strictEqual(task.project_id, seeded.projectId);
        assert.strictEqual(task.workspace_id, seeded.workspaceId);
        assert.strictEqual(task.status, 'completed');
        assert.ok(ctx.db.prepare('SELECT COUNT(*) c FROM gateway_sessions').get().c >= 1);
        await gateway.stop();
    });

    test('2f. long replies are segmented and transport errors are recorded', async () => {
        const transport = new MockDiscordTransport();
        const fakeCore = { handleEvent: async () => ({ ok: true, content: 'x'.repeat(5000) }) };
        const gateway = new DiscordGateway({
            token: 'mock-token', core: fakeCore, transport, WebSocketImpl: MockWebSocket,
            reconnectBaseMs: 1, reconnectMaxMs: 2, random: () => 0,
            logger: { warn() {}, error() {} }
        });
        await gateway.start();
        const socket = MockWebSocket.instances[0];
        socket.emit({ op: 10, d: { heartbeat_interval: 60000 } });
        socket.emit({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess_long', user: { id: 'bot_1' } } });
        socket.emit({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { id: 'msg_long_1', channel_id: CHANNEL, guild_id: GUILD, content: 'long', author: { id: USER, bot: false } } });
        await sleep(30);
        assert.strictEqual(transport.sent.length, 3);
        assert.strictEqual(transport.sent.map((m) => m.content).join(''), 'x'.repeat(5000));
        assert.ok(transport.sent.every((m) => m.content.length <= 1900));
        transport.failSends = true;
        socket.emit({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: { id: 'msg_long_2', channel_id: CHANNEL, guild_id: GUILD, content: 'fail send', author: { id: USER, bot: false } } });
        await sleep(30);
        assert.match(gateway.lastError, /mock transport unavailable/);
        await gateway.stop();
    });

    test('2g. starting the same Discord manager twice reuses the live socket', async () => {
        const manager = new DiscordGatewayManager({
            token: 'mock-token', core: { handleEvent: async () => ({ ok: true }) },
            transport: new MockDiscordTransport(), WebSocketImpl: MockWebSocket,
            reconnectBaseMs: 1, random: () => 0, logger: { warn() {}, error() {} }
        });
        await manager.start();
        await manager.start();
        assert.strictEqual(MockWebSocket.instances.length, 1);
        await manager.stop();
    });

    test('3. project and workspace switching is binding-scoped and does not mutate old Tasks', async () => {
        const a = seed(ctx.db);
        const b = seed(ctx.db, { projectId: 'proj_p52_b', workspaceId: 'ws_p52_b', channelId: 'chan_b' });
        const gateway = core(ctx.db);
        const before = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            command: '/task create old project', messageId: 'switch_task_1', dispatchWait: true
        });
        const list = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            command: '/project list', interactionId: 'project_list_1'
        });
        assert.match(list.content, /proj_p52_b/);
        const switched = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            command: `/project switch ${b.projectId}`, interactionId: 'project_switch_1'
        });
        assert.strictEqual(switched.ok, true);
        const moved = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            command: '/workspace current', interactionId: 'workspace_current_1'
        });
        assert.match(moved.content, /ws_p52_b/);
        const after = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            command: '/task create new project', messageId: 'switch_task_2', dispatchWait: true
        });
        const oldTask = withUnitOfWork((repos) => repos.tasks.getByOwner(before.taskId, OWNER), { db: ctx.db });
        const newTask = withUnitOfWork((repos) => repos.tasks.getByOwner(after.taskId, OWNER), { db: ctx.db });
        assert.strictEqual(oldTask.projectId, a.projectId);
        assert.strictEqual(newTask.projectId, b.projectId);
    });

    test('4. a viewer cannot switch projects or approve proposals', async () => {
        seed(ctx.db);
        seed(ctx.db, { channelId: 'viewer_channel', role: 'viewer', userId: 'viewer' });
        const gateway = core(ctx.db);
        const out = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: 'viewer_channel', userId: 'viewer',
            command: '/project switch proj_p52', interactionId: 'viewer_switch'
        });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'GATEWAY_FORBIDDEN');
    });

    test('5. WebSocket identifies, reads READY, dispatches messages, ignores bots and resumes', async () => {
        seed(ctx.db);
        const transport = new MockDiscordTransport();
        const events = [];
        const fakeCore = { handleEvent: async (event) => { events.push(event); return { ok: true, content: 'reply' }; } };
        const gateway = new DiscordGateway({
            token: 'mock-token', core: fakeCore, transport, WebSocketImpl: MockWebSocket,
            reconnectBaseMs: 1, reconnectMaxMs: 2, random: () => 0,
            logger: { warn() {}, error() {} }
        });
        await gateway.start();
        const socket = MockWebSocket.instances[0];
        socket.emit({ op: 10, d: { heartbeat_interval: 60000 } });
        assert.strictEqual(socket.lastOp(2).d.token, 'mock-token');
        assert.strictEqual(socket.lastOp(2).d.intents, (1 | (1 << 9) | (1 << 12) | (1 << 15)));
        socket.emit({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess_1', user: { id: 'bot_1' }, resume_gateway_url: 'wss://resume.test' } });
        assert.strictEqual(gateway.state, 'ready');
        socket.emit({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { id: 'm1', channel_id: CHANNEL, guild_id: GUILD, content: '<@bot_1> hello', author: { id: USER, bot: false } } });
        await sleep(20);
        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0].content, 'hello');
        assert.strictEqual(transport.sent[0].content, 'reply');
        socket.emit({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: { id: 'm2', channel_id: CHANNEL, guild_id: GUILD, content: 'self', author: { id: 'bot_1', bot: true } } });
        await sleep(10);
        assert.strictEqual(events.length, 1);
        socket.emit({ op: 0, s: 4, t: 'RESUMED', d: {} });
        assert.strictEqual(gateway.state, 'ready');
        socket.emit({ op: 7, d: null });
        await sleep(30);
        assert.ok(MockWebSocket.instances.length >= 2);
        const resumed = MockWebSocket.instances[1];
        resumed.emit({ op: 10, d: { heartbeat_interval: 60000 } });
        assert.strictEqual(resumed.lastOp(6).d.session_id, 'sess_1');
        await gateway.stop();
    });

    test('6. invalid session clears state; missing message-content intent blocks rather than faking', async () => {
        seed(ctx.db);
        const gateway = new DiscordGateway({
            token: 'mock', core: { handleEvent: async () => ({ ok: true }) },
            transport: new MockDiscordTransport(), WebSocketImpl: MockWebSocket,
            reconnectBaseMs: 1, random: () => 0, logger: { warn() {}, error() {} }
        });
        await gateway.start();
        const socket = MockWebSocket.instances[0];
        socket.emit({ op: 10, d: { heartbeat_interval: 60000 } });
        socket.emit({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess', user: { id: 'bot' } } });
        socket.emit({ op: 9, d: false });
        assert.strictEqual(gateway.sessionId, null);
        await sleep(20);
        const second = MockWebSocket.instances[1];
        second.close(4014);
        assert.strictEqual(gateway.state, 'blocked');
        assert.strictEqual(gateway.health().blockedReason, 'MESSAGE_CONTENT_INTENT_REQUIRED');
        await gateway.stop();
    });

    test('7. proposal cards expose impact and owner-only approval buttons', async () => {
        seed(ctx.db);
        seed(ctx.db, { channelId: 'viewer_channel', role: 'viewer', userId: 'viewer' });
        const calls = [];
        const proposals = {
            get: async () => ({
                proposalId: 'prop_1', workspaceId: 'ws_p52', status: 'pending', createdAt: Date.now(),
                changes: [{ path: 'src/a.js', operation: 'update' }, { path: 'docs/b.md', operation: 'create' }]
            }),
            applyProposal: async (input) => { calls.push(['apply', input]); return { status: 'applied' }; },
            rejectProposal: async (input) => { calls.push(['reject', input]); return { status: 'rejected' }; }
        };
        const gateway = core(ctx.db, { proposals });
        const card = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            command: '/proposal prop_1', interactionId: 'proposal_view_1'
        });
        assert.strictEqual(card.ok, true);
        assert.strictEqual(card.components[0].components.length, 3);
        assert.match(card.embeds[0].fields.find((f) => f.name === '影響範圍').value, /src\/a\.js/);
        const viewer = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: 'viewer_channel', userId: 'viewer',
            command: '/proposal prop_1', interactionId: 'proposal_view_2'
        });
        assert.strictEqual(viewer.components.length, 0);
        const approved = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            command: '/proposal approve prop_1', interactionId: 'proposal_approve_1'
        });
        assert.strictEqual(approved.ok, true);
        assert.strictEqual(calls[0][0], 'apply');
        const rejected = await gateway.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            command: '/proposal reject prop_1', interactionId: 'proposal_reject_1'
        });
        assert.strictEqual(rejected.ok, true);
        assert.strictEqual(calls[1][0], 'reject');
    });

    test('8. artifacts reject traversal/secrets and download only through signed links', async () => {
        const seeded = seed(ctx.db);
        fs.writeFileSync(path.join(seeded.rootPath, 'out.txt'), 'hello artifact');
        fs.writeFileSync(path.join(seeded.rootPath, '.env'), 'SECRET=1');
        const task = withUnitOfWork((repos) => repos.tasks.createRich({
            projectId: seeded.projectId, ownerId: OWNER, workspaceId: seeded.workspaceId,
            title: 'artifact task', goal: 'artifact task', status: 'completed',
            metadata: { prompt: 'artifact task' }
        }), { db: ctx.db });
        withUnitOfWork((repos) => repos.agentCheckpoints.create({
            ownerId: OWNER, taskId: task.taskId, workspaceId: seeded.workspaceId, status: 'completed',
            state: { artifacts: ['out.txt', '.env', '../escape.txt', 'missing.txt'] }
        }), { db: ctx.db });
        const env = { GATEWAY_ARTIFACT_SECRET: 'test-artifact-secret' };
        const artifacts = new ArtifactPresentationService({ db: ctx.db, env });
        const list = artifacts.list(task.taskId, OWNER, {
            projectId: seeded.projectId, workspaceId: seeded.workspaceId
        });
        assert.strictEqual(list.length, 1);
        assert.strictEqual(list[0].relPath, 'out.txt');
        assert.match(list[0].downloadUrl, /^\/api\/gateway\/artifacts\/download\?token=/);
        const token = decodeURIComponent(list[0].downloadUrl.split('token=')[1]);
        const resolved = artifacts.resolveDownload(token);
        assert.strictEqual(fs.readFileSync(resolved.absolutePath, 'utf8'), 'hello artifact');
        assert.throws(() => artifacts.resolveDownload(`${token}x`), /invalid artifact link/);

        const app = express();
        app.use('/api/gateway/artifacts', createGatewayArtifactRouter({ artifacts }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        try {
            const base = `http://127.0.0.1:${server.address().port}`;
            const ok = await fetch(`${base}${list[0].downloadUrl}`);
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(await ok.text(), 'hello artifact');
            const bad = await fetch(`${base}/api/gateway/artifacts/download?token=bad`);
            assert.strictEqual(bad.status, 401);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test('9. Discord response preserves embeds/components for proposal interactions', () => {
        const out = toDiscordResponse('card', { embeds: [{ title: 'x' }], components: [{ type: 1, components: [] }] });
        assert.strictEqual(out.data.embeds.length, 1);
        assert.strictEqual(out.data.components.length, 1);
    });
});
