// P1.5-B: the existing domain services must run on SQLite end to end.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDb } = require('./helpers/p15TestDb');
const { TaskService } = require('../src/services/taskService');
const { WorkspaceService } = require('../src/services/workspaceService');
const { AgentCheckpointService } = require('../src/services/agentCheckpointService');
const {
    SqliteTaskStore,
    SqliteWorkspaceStore,
    SqliteCheckpointStore
} = require('../src/services/sqliteStorageAdapters');
const { ProjectRepository } = require('../src/db/sqliteRepositories');
const { isDomainError } = require('../src/services/domainErrors');

const OWNER = 'owner_p15_services';
const CONV = 'conversation-p15-services';

function seedWorkspace(ctx, { workspaceId = 'ws_services0000001', owner = OWNER, rootPath = 'C:/tmp/svc' } = {}) {
    const project = new ProjectRepository(ctx.db).create({ name: 'Svc' });
    ctx.db.prepare(`INSERT INTO workspaces (workspace_id, project_id, name, root_path, owner_id, session_id)
                    VALUES (?, ?, 'svc', ?, ?, 'sess-svc')`).run(workspaceId, project.projectId, rootPath, owner);
    return { projectId: project.projectId, workspaceId };
}

test.describe('P1.5 TaskService on SQLite', () => {
    let ctx;
    let svc;
    test.beforeEach(() => {
        ctx = makeTempDb('task-svc');
        seedWorkspace(ctx);
        svc = new TaskService(
            new SqliteTaskStore(ctx.db),
            new WorkspaceService(new SqliteWorkspaceStore(ctx.db))
        );
    });
    test.afterEach(() => ctx.cleanup());

    test('1. TaskService.default() is SQLite-backed', () => {
        const def = TaskService.default();
        assert.strictEqual(def.store.constructor.name, 'SqliteTaskStore');
    });

    test('2. createTask persists the task, its event and its outbox row', async () => {
        const created = await svc.createTask({
            ownerId: OWNER,
            conversationId: CONV,
            workspaceId: 'ws_services0000001',
            title: 'Durable task',
            goal: 'persist me'
        });
        assert.strictEqual(created.status, 'pending');

        const row = ctx.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(created.taskId);
        assert.ok(row, 'task row must exist in SQLite');
        assert.strictEqual(row.owner_id, OWNER);
        assert.strictEqual(JSON.parse(row.metadata_json).conversationId, CONV);
        assert.strictEqual(ctx.db.prepare(`SELECT COUNT(*) c FROM task_events WHERE task_id = ? AND event_type = 'task_created'`).get(created.taskId).c, 1);
        assert.ok(ctx.db.prepare(`SELECT COUNT(*) c FROM sync_outbox WHERE entity_id = ?`).get(created.taskId).c >= 1);

        const read = await svc.getTask(created.taskId, OWNER);
        assert.strictEqual(read.taskId, created.taskId);
        assert.strictEqual(read.conversationId, CONV);
    });

    test('3. listTasks filters by conversation without cross-contamination', async () => {
        const a = await svc.createTask({ ownerId: OWNER, conversationId: CONV, workspaceId: 'ws_services0000001', title: 'A', goal: 'a' });
        await svc.createTask({ ownerId: OWNER, conversationId: 'conversation-other', workspaceId: 'ws_services0000001', title: 'B', goal: 'b' });

        const mine = await svc.listTasks(OWNER, { conversationId: CONV });
        assert.deepStrictEqual(mine.map(t => t.taskId), [a.taskId]);
        assert.strictEqual((await svc.listTasks(OWNER)).length, 2);
    });

    test('4. status transitions are persisted and invalid ones rejected', async () => {
        const created = await svc.createTask({ ownerId: OWNER, conversationId: CONV, workspaceId: 'ws_services0000001', title: 'T', goal: 'g' });
        await svc.updateTask(created.taskId, OWNER, { status: 'running' });
        const done = await svc.updateTask(created.taskId, OWNER, { status: 'completed' });
        assert.strictEqual(done.status, 'completed');

        const row = ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(created.taskId);
        assert.strictEqual(row.status, 'completed');
        assert.strictEqual(ctx.db.prepare(`SELECT COUNT(*) c FROM task_events WHERE task_id = ? AND event_type = 'task_completed'`).get(created.taskId).c, 1);

        await assert.rejects(() => svc.updateTask(created.taskId, OWNER, { status: 'running' }), (err) => err.status === 400);
    });

    test('5. cross-owner reads are 404 and never leak rows', async () => {
        const created = await svc.createTask({ ownerId: OWNER, conversationId: CONV, workspaceId: 'ws_services0000001', title: 'T', goal: 'g' });
        await assert.rejects(() => svc.getTask(created.taskId, 'someone_else'), (err) => err.status === 404);
        assert.deepStrictEqual(await svc.listTasks('someone_else'), []);
    });
});

test.describe('P1.5 WorkspaceService on SQLite', () => {
    let ctx;
    let svc;
    let previousRoot;
    test.beforeEach(() => {
        ctx = makeTempDb('ws-svc');
        previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = path.join(ctx.dir, 'workspaces');
        svc = new WorkspaceService(new SqliteWorkspaceStore(ctx.db));
    });
    test.afterEach(() => {
        if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
        else process.env.WORKSPACE_ROOT = previousRoot;
        ctx.cleanup();
    });

    test('6. create persists metadata and creates the derived directory', async () => {
        const ws = await svc.create({ sessionId: 'sess-ws-svc', owner: OWNER });
        const row = ctx.db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(ws.workspaceId);
        assert.ok(row, 'workspace row must exist');
        assert.strictEqual(row.owner_id, OWNER);
        assert.strictEqual(row.session_id, 'sess-ws-svc');
        assert.strictEqual(row.root_path, ws.rootPath);
        assert.ok(fs.existsSync(ws.rootPath), 'workspace directory must exist on disk');
        assert.ok(ws.rootPath.startsWith(process.env.WORKSPACE_ROOT));
        assert.ok(row.project_id && row.project_id !== 'proj_default');
    });

    test('7. create is idempotent per session and owner', async () => {
        const first = await svc.create({ sessionId: 'sess-idem', owner: OWNER });
        const second = await svc.create({ sessionId: 'sess-idem', owner: OWNER });
        assert.strictEqual(first.workspaceId, second.workspaceId);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM workspaces').get().c, 1);
    });

    test('8. archive updates SQLite and cross-owner access is 404', async () => {
        const ws = await svc.create({ sessionId: 'sess-archive', owner: OWNER });
        const archived = await svc.archive(ws.workspaceId, OWNER);
        assert.strictEqual(archived.status, 'archived');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM workspaces WHERE workspace_id = ?').get(ws.workspaceId).status, 'archived');
        await assert.rejects(() => svc.getById(ws.workspaceId, 'someone_else'), (err) => err.status === 404);
    });
});

test.describe('P1.5 AgentCheckpointService on SQLite', () => {
    let ctx;
    let svc;
    test.beforeEach(() => {
        ctx = makeTempDb('cp-svc');
        svc = new AgentCheckpointService(new SqliteCheckpointStore(ctx.db));
    });
    test.afterEach(() => ctx.cleanup());

    test('9. AgentCheckpointService.default() is SQLite-backed', () => {
        assert.strictEqual(AgentCheckpointService.default().store.constructor.name, 'SqliteCheckpointStore');
    });

    test('10. create/update keep CAS semantics and durable versions', async () => {
        const cp = await svc.create({ ownerId: OWNER, sessionId: 'sess-cp-svc', state: { step: 1 } });
        assert.strictEqual(cp.version, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM agent_checkpoints WHERE checkpoint_id = ?').get(cp.checkpointId).c, 1);

        const updated = await svc.update(cp.checkpointId, OWNER, { state: { step: 2 }, expectedVersion: 1 });
        assert.strictEqual(updated.version, 2);
        assert.deepStrictEqual(updated.state, { step: 2 });

        await assert.rejects(
            () => svc.update(cp.checkpointId, OWNER, { state: { step: 3 }, expectedVersion: 1 }),
            (err) => err.status === 409 && err.code === 'CHECKPOINT_CONFLICT'
        );
        assert.strictEqual(ctx.db.prepare('SELECT version FROM agent_checkpoints WHERE checkpoint_id = ?').get(cp.checkpointId).version, 2);
    });

    test('11. cross-owner checkpoint reads fail with 404', async () => {
        const cp = await svc.create({ ownerId: OWNER, state: { step: 1 } });
        await assert.rejects(() => svc.getById(cp.checkpointId, 'someone_else'), (err) => isDomainError(err) || err.status === 404);
    });
});
