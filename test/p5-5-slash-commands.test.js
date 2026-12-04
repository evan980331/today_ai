// P5.5 slash commands: definitions, registration payload, parsing, deferred ACK
// inside the 3 second window, owner/viewer isolation and idempotency.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { EntryDispatch } = require('../src/services/entry/entryDispatchService');
const { GatewayCore } = require('../src/services/gateway/gatewayCore');
const { DiscordGateway } = require('../src/services/gateway/discordGateway');
const { MockDiscordTransport, parseDiscordInteraction } = require('../src/services/gateway/discordAdapter');
const { buildBulkOverwritePayload, registerCommands } = require('../src/services/gateway/discordCommands');

const OWNER = 'owner_p55';
const PROJECT = 'proj_p55';
const WORKSPACE = 'ws_p55';
const CHANNEL = 'chan_p55';
const USER = 'user_p55';
const GUILD = 'guild_p55';

function seedBinding(db, { role = 'owner', userId = USER } = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P5.5' });
        if (!repos.workspaces.getById(WORKSPACE)) {
            repos.workspaces.create({
                workspaceId: WORKSPACE, projectId: PROJECT, name: 'P5.5 workspace',
                rootPath: 'D:\\tmp\\p55', ownerId: OWNER
            });
        }
        const existing = repos.gatewayBindings.resolve({ platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId });
        if (existing) return existing;
        return repos.gatewayBindings.create({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId,
            ownerId: OWNER, projectId: PROJECT, workspaceId: WORKSPACE, role
        });
    }, { db });
}

function coreFor(db, transport) {
    return new GatewayCore({
        db,
        transport,
        entry: new EntryDispatch({ db, env: { TASK_ENTRY_TASK: 'on', TASK_ENTRY_CHAT: 'on' }, logger: { error() {} } }),
        logger: { error() {}, warn() {} }
    });
}

function gatewayFor(core, transport) {
    return new DiscordGateway({
        token: 'test-token',
        core,
        transport,
        applicationId: 'app_p55',
        WebSocketImpl: class FakeSocket {}
    });
}

function commandPayload({ id, name, options = [], userId = USER, type = 2 }) {
    return {
        id,
        application_id: 'app_p55',
        type,
        token: `tok_${id}`,
        guild_id: GUILD,
        channel_id: CHANNEL,
        member: { user: { id: userId } },
        data: type === 2
            ? { name, options }
            : { custom_id: name }
    };
}

test.describe('P5.5 slash commands', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p55'); seedBinding(ctx.db); });
    test.afterEach(() => ctx.cleanup());

    test('1. command definitions are valid and include every required command', () => {
        const payload = buildBulkOverwritePayload();
        const names = payload.map((c) => c.name);
        assert.deepStrictEqual(names.sort(), ['help', 'status', 'task', 'worker']);
        const task = payload.find((c) => c.name === 'task');
        const subs = task.options.map((o) => o.name);
        for (const required of ['create', 'list', 'show', 'cancel', 'pause', 'resume', 'redispatch']) {
            assert.ok(subs.includes(required), `missing task ${required}`);
        }
        assert.ok(payload.find((c) => c.name === 'worker').options.map((o) => o.name).includes('status'));
        // Deep copy: callers cannot mutate the module definitions.
        payload[0].name = 'changed';
        assert.strictEqual(buildBulkOverwritePayload()[0].name, 'help');
    });

    test('2. registration uses one bulk overwrite PUT and never logs the token', async () => {
        let captured = null;
        const fetchImpl = async (url, options) => {
            captured = { url, options };
            return { ok: true, status: 200, json: async () => [{ name: 'help' }, { name: 'task' }] };
        };
        const result = await registerCommands({ applicationId: 'app_1', token: 'secret-token', fetchImpl });
        assert.strictEqual(result.ok, true);
        assert.match(captured.url, /\/applications\/app_1\/commands$/);
        assert.strictEqual(captured.options.method, 'PUT');
        assert.strictEqual(JSON.parse(captured.options.body).length, 4);
        assert.ok(!JSON.stringify(result).includes('secret-token'));

        const missing = await registerCommands({ applicationId: '', token: 'x', fetchImpl });
        assert.strictEqual(missing.ok, false);
    });

    test('3. slash options normalize to the existing action model', () => {
        const create = parseDiscordInteraction(commandPayload({
            id: 'i1', name: 'task',
            options: [{ type: 1, name: 'create', options: [{ type: 3, name: 'text', value: 'fix bug' }] }]
        }));
        assert.strictEqual(create.command, 'task create');
        assert.strictEqual(create.options.prompt, 'fix bug');

        const show = parseDiscordInteraction(commandPayload({
            id: 'i2', name: 'task',
            options: [{ type: 1, name: 'show', options: [{ type: 3, name: 'task_id', value: 'task_abc' }] }]
        }));
        assert.strictEqual(show.command, 'task show');
        assert.strictEqual(show.options.taskId, 'task_abc');

        const worker = parseDiscordInteraction(commandPayload({
            id: 'i3', name: 'worker',
            options: [{ type: 1, name: 'status', options: [{ type: 3, name: 'worker_id', value: 'worker_x' }] }]
        }));
        assert.strictEqual(worker.command, 'worker status');
        assert.strictEqual(worker.options.workerId, 'worker_x');
    });

    test('4. interaction is deferred before running and then edits the original', async () => {
        const transport = new MockDiscordTransport();
        const core = coreFor(ctx.db, transport);
        const gateway = gatewayFor(core, transport);
        await gateway._onInteraction(commandPayload({ id: 'int_status', name: 'status' }));
        assert.strictEqual(transport.deferred.length, 1);
        assert.strictEqual(transport.deferred[0].type, 5);
        assert.strictEqual(transport.deferred[0].ephemeral, false);
        assert.strictEqual(transport.editedOriginal.length, 1);
        assert.match(transport.editedOriginal[0].content, /Stella/);
        assert.match(transport.editedOriginal[0].content, /Tasks：/);
    });

    test('5. unauthorized user gets an ephemeral defer and an edit, never a Task', async () => {
        seedBinding(ctx.db, { userId: 'viewer_p55', role: 'viewer' });
        const transport = new MockDiscordTransport();
        const core = coreFor(ctx.db, transport);
        const gateway = gatewayFor(core, transport);
        await gateway._onInteraction(commandPayload({ id: 'int_unknown', name: 'status', userId: 'stranger' }));
        assert.strictEqual(transport.deferred[0].ephemeral, true);
        assert.match(transport.editedOriginal[0].content, /未被授權/);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
    });

    test('6. viewer is read-only: a create command returns a permission error', async () => {
        withUnitOfWork((repos) => {
            repos.gatewayBindings.create({
                platform: 'discord', guildId: GUILD, channelId: 'chan_viewer', userId: 'viewer_p55',
                ownerId: OWNER, projectId: PROJECT, workspaceId: WORKSPACE, role: 'viewer'
            });
        }, { db: ctx.db });
        const transport = new MockDiscordTransport();
        const core = coreFor(ctx.db, transport);
        const gateway = gatewayFor(core, transport);
        const payload = commandPayload({
            id: 'int_viewer_create', name: 'task',
            options: [{ type: 1, name: 'create', options: [{ type: 3, name: 'text', value: 'do work' }] }],
            userId: 'viewer_p55'
        });
        payload.channel_id = 'chan_viewer';
        await gateway._onInteraction(payload);
        assert.match(transport.editedOriginal[0].content, /owner 權限/);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
    });

    test('7. duplicate interaction id is idempotent and never creates a second Task', async () => {
        const transport = new MockDiscordTransport();
        const core = coreFor(ctx.db, transport);
        const gateway = gatewayFor(core, transport);
        const payload = commandPayload({
            id: 'int_dup', name: 'task',
            options: [{ type: 1, name: 'create', options: [{ type: 3, name: 'text', value: 'hello' }] }]
        });
        await gateway._onInteraction(payload);
        await gateway._onInteraction(payload);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1);
        assert.match(transport.editedOriginal[1].content, /idempotent/);
    });

    test('8. /task show and /worker status read the existing snapshot model', async () => {
        const transport = new MockDiscordTransport();
        const core = coreFor(ctx.db, transport);
        const created = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            interactionId: 'int_create_show', command: 'task create', options: { prompt: 'show me' },
            dispatchWait: true
        });
        assert.strictEqual(created.ok, true);
        const shown = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            interactionId: 'int_show', command: 'task show', options: { taskId: created.taskId }
        });
        assert.match(shown.content, /最近事件/);
        assert.match(shown.content, /Task task_/);

        withUnitOfWork((repos) => repos.tasks._getDb().prepare(`
            INSERT INTO workers (worker_id, owner_id, name, status, runtime, capabilities_json, task_types_json,
                                 current_version, created_at, updated_at)
            VALUES ('worker_p55', ?, 'Coding Worker', 'enabled', 'fake_runtime', '["coding"]', '["coding"]', 2, ?, ?)
        `).run(OWNER, new Date().toISOString(), new Date().toISOString()), { db: ctx.db });
        const worker = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            interactionId: 'int_worker', command: 'worker status', options: { workerId: 'worker_p55' }
        });
        assert.match(worker.content, /Coding Worker/);
        assert.match(worker.content, /v2/);
        const missing = await core.handleEvent({
            platform: 'discord', guildId: GUILD, channelId: CHANNEL, userId: USER,
            interactionId: 'int_worker_missing', command: 'worker status', options: { workerId: 'nope' }
        });
        assert.strictEqual(missing.ok, false);
        assert.strictEqual(missing.code, 'GATEWAY_WORKER_NOT_FOUND');
    });

    test('9. component interaction is deferred as an update (type 6) and answered', async () => {
        const transport = new MockDiscordTransport();
        const core = coreFor(ctx.db, transport);
        const gateway = gatewayFor(core, transport);
        await gateway._onInteraction(commandPayload({
            id: 'int_component', name: 'proposal:view:prop_missing', type: 3
        }));
        assert.strictEqual(transport.deferred[0].type, 6);
        assert.strictEqual(transport.deferred[0].component, true);
        assert.match(transport.editedOriginal[0].content, /無法完成/);
    });

    test('10. interaction response falls back to a follow-up when the original edit fails', async () => {
        const transport = new MockDiscordTransport({ failEditOriginal: true });
        const core = coreFor(ctx.db, transport);
        const gateway = gatewayFor(core, transport);
        await gateway._onInteraction(commandPayload({ id: 'int_followup', name: 'help' }));
        assert.strictEqual(transport.followups.length, 1);
        assert.match(transport.followups[0].content, /Stella/);
    });
});
