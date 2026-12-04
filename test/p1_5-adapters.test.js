// P1.5-A: SQLite adapter acceptance (no fake task/workspace/project).
const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const {
    SqliteWorkspaceStore,
    SqliteTaskStore,
    SqliteCheckpointStore,
    ownerProjectId
} = require('../src/services/sqliteStorageAdapters');
const { ProjectRepository, TaskRepository } = require('../src/db/sqliteRepositories');
const { isDomainError, CODES } = require('../src/services/domainErrors');

const OWNER = 'owner_p15_a';

test.describe('P1.5 SQLite Workspace adapter', () => {
    let ctx;
    let store;
    test.beforeEach(() => {
        ctx = makeTempDb('ws-adapt');
        store = new SqliteWorkspaceStore(ctx.db);
    });
    test.afterEach(() => ctx.cleanup());

    test('1. binds a workspace to the project the caller passed in', async () => {
        const project = new ProjectRepository(ctx.db).create({ name: 'Alpha' });
        const ws = await store.create({
            workspaceId: 'ws_alpha0000000001',
            sessionId: 'sess-alpha',
            owner: OWNER,
            rootPath: 'C:/tmp/alpha',
            projectId: project.projectId
        });
        assert.strictEqual(ws.projectId, project.projectId);
        assert.strictEqual(ws.sessionId, 'sess-alpha');
        assert.strictEqual(ws.owner, OWNER);
        assert.strictEqual(ws.rootPath, 'C:/tmp/alpha');
        assert.notStrictEqual(ws.projectId, 'proj_default');
    });

    test('2. two projects keep separate workspaces and no shared default project', async () => {
        const a = new ProjectRepository(ctx.db).create({ name: 'A' });
        const b = new ProjectRepository(ctx.db).create({ name: 'B' });
        await store.create({ workspaceId: 'ws_proj_a000000001', owner: OWNER, rootPath: 'C:/tmp/a', projectId: a.projectId });
        await store.create({ workspaceId: 'ws_proj_b000000001', owner: OWNER, rootPath: 'C:/tmp/b', projectId: b.projectId });

        const rows = ctx.db.prepare('SELECT workspace_id, project_id FROM workspaces ORDER BY workspace_id').all();
        assert.deepStrictEqual(rows.map(r => r.project_id), [a.projectId, b.projectId]);
        assert.ok(!rows.some(r => r.project_id === 'proj_default'));
    });

    test('3. rejects an unknown project id instead of inventing one', async () => {
        await assert.rejects(
            () => store.create({ workspaceId: 'ws_badproj0000001', owner: OWNER, rootPath: 'C:/tmp/x', projectId: 'proj_missing' }),
            (err) => isDomainError(err) && err.code === CODES.NOT_FOUND
        );
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM projects').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM workspaces').get().c, 0);
    });

    test('4. without a project it uses the owner real project (never proj_default)', async () => {
        const ws = await store.create({ workspaceId: 'ws_ownerproj00001', owner: OWNER, rootPath: 'C:/tmp/own' });
        assert.strictEqual(ws.projectId, ownerProjectId(OWNER));
        const project = new ProjectRepository(ctx.db).getById(ownerProjectId(OWNER));
        assert.ok(project, 'owner project row must exist');
        assert.notStrictEqual(project.projectId, 'proj_default');
    });

    test('5. create is idempotent and keeps the resolved path', async () => {
        const project = new ProjectRepository(ctx.db).create({ name: 'Idem' });
        const input = { workspaceId: 'ws_idem000000001', sessionId: 'sess-idem', owner: OWNER, rootPath: 'C:/tmp/idem', projectId: project.projectId };
        const first = await store.create(input);
        const second = await store.create(input);
        assert.strictEqual(first.workspaceId, second.workspaceId);
        assert.strictEqual(second.rootPath, 'C:/tmp/idem');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM workspaces').get().c, 1);
    });

    test('6. getActiveBySession is owner-scoped', async () => {
        const project = new ProjectRepository(ctx.db).create({ name: 'OwnerScoped' });
        await store.create({ workspaceId: 'ws_scope000000001', sessionId: 'sess-shared', owner: OWNER, rootPath: 'C:/tmp/s1', projectId: project.projectId });
        const mine = await store.getActiveBySession('sess-shared', OWNER);
        const other = await store.getActiveBySession('sess-shared', 'someone_else');
        assert.strictEqual(mine.workspaceId, 'ws_scope000000001');
        assert.strictEqual(other, null);
    });

    test('7. a missing root_path is rejected before touching the database', async () => {
        await assert.rejects(() => store.create({ workspaceId: 'ws_noroot0000001', owner: OWNER }), (err) => isDomainError(err));
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM workspaces').get().c, 0);
    });
});

test.describe('P1.5 SQLite Task adapter', () => {
    let ctx;
    let store;
    const mk = (n, extra = {}) => ({
        taskId: `task_${n.toString(16).padStart(24, '0')}`,
        ownerId: OWNER,
        title: `Task ${n}`,
        goal: `Goal ${n}`,
        conversationId: 'conv_a',
        ...extra
    });

    test.beforeEach(() => {
        ctx = makeTempDb('task-adapt');
        store = new SqliteTaskStore(ctx.db);
    });
    test.afterEach(() => ctx.cleanup());

    test('8. conversationId filter is applied in SQL and isolates conversations', async () => {
        await store.create(mk(1, { conversationId: 'conv_a' }));
        await store.create(mk(2, { conversationId: 'conv_b' }));
        await store.create(mk(3, { conversationId: 'conv_a' }));

        const a = await store.listByOwner(OWNER, { conversationId: 'conv_a' });
        const b = await store.listByOwner(OWNER, { conversationId: 'conv_b' });
        assert.deepStrictEqual(a.map(t => t.taskId).sort(), [mk(1).taskId, mk(3).taskId].sort());
        assert.deepStrictEqual(b.map(t => t.taskId), [mk(2).taskId]);
        assert.strictEqual(a[0].conversationId, 'conv_a');
    });

    test('9. combined filters (conversationId + status + workspaceId)', async () => {
        const project = new ProjectRepository(ctx.db).create({ name: 'Combo' });
        ctx.db.prepare(`INSERT INTO workspaces (workspace_id, project_id, name, root_path, owner_id, session_id)
                        VALUES ('ws_combo000000001', ?, 'c', 'C:/tmp/c', ?, 'sess-c')`).run(project.projectId, OWNER);

        await store.create(mk(4, { conversationId: 'conv_c', workspaceId: 'ws_combo000000001' }));
        await store.create(mk(5, { conversationId: 'conv_c', workspaceId: 'ws_combo000000001' }));
        await store.update(mk(5).taskId, OWNER, 'pending', { status: 'running' });

        const pending = await store.listByOwner(OWNER, { conversationId: 'conv_c', status: 'pending', workspaceId: 'ws_combo000000001' });
        const running = await store.listByOwner(OWNER, { conversationId: 'conv_c', status: 'running' });
        assert.deepStrictEqual(pending.map(t => t.taskId), [mk(4).taskId]);
        assert.deepStrictEqual(running.map(t => t.taskId), [mk(5).taskId]);
    });

    test('10. empty filter returns all owner tasks, unknown filter returns none', async () => {
        await store.create(mk(6));
        await store.create(mk(7));
        assert.strictEqual((await store.listByOwner(OWNER)).length, 2);
        assert.strictEqual((await store.listByOwner(OWNER, { conversationId: 'conv_none' })).length, 0);
        assert.strictEqual((await store.listByOwner(OWNER, { status: 'completed' })).length, 0);
    });

    test('11. owner isolation and pagination limit', async () => {
        await store.create(mk(8));
        await store.create(mk(9));
        await store.create(mk(10, { ownerId: 'other_owner' }));
        assert.strictEqual((await store.listByOwner(OWNER)).length, 2);
        assert.strictEqual((await store.listByOwner('other_owner')).length, 1);
        assert.strictEqual((await store.listByOwner(OWNER, { limit: 1 })).length, 1);
        assert.strictEqual((await store.getById(mk(8).taskId, 'other_owner')), null);
    });

    test('12. a task with a legacy id format is stored and read back', async () => {
        const legacyId = `task_${'a'.repeat(24)}`;
        await store.create({ taskId: legacyId, ownerId: OWNER, title: 'Legacy', goal: 'g', conversationId: 'conv_l' });
        const read = await store.getById(legacyId, OWNER);
        assert.strictEqual(read.taskId, legacyId);
    });

    test('13. an unknown workspace cannot be attached (no phantom workspace)', async () => {
        await assert.rejects(
            () => store.create(mk(11, { workspaceId: 'ws_does_not_exist' })),
            (err) => isDomainError(err) && err.code === CODES.PERSISTENCE
        );
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
    });
});

test.describe('P1.5 SQLite Checkpoint adapter', () => {
    let ctx;
    let store;
    let task;

    test.beforeEach(async () => {
        ctx = makeTempDb('cp-adapt');
        store = new SqliteCheckpointStore(ctx.db);
        const project = new ProjectRepository(ctx.db).create({ name: 'CP' });
        const taskStore = new SqliteTaskStore(ctx.db);
        task = await taskStore.create({
            taskId: `task_${'b'.repeat(24)}`,
            ownerId: OWNER,
            title: 'Checkpoint task',
            goal: 'checkpoint',
            conversationId: 'conv_cp'
        });
        void project;
    });
    test.afterEach(() => ctx.cleanup());

    test('14. never creates a fake task for a checkpoint', async () => {
        const before = ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c;
        await assert.rejects(
            () => store.create({
                checkpointId: 'checkpoint_missing_task',
                ownerId: OWNER,
                taskId: 'task_ffffffffffffffffffffffff',
                status: 'running',
                state: { step: 1 }
            }),
            (err) => isDomainError(err) && err.code === CODES.NOT_FOUND
        );
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, before);
        assert.strictEqual(ctx.db.prepare(`SELECT COUNT(*) c FROM tasks WHERE title = 'Checkpoint Task'`).get().c, 0);
    });

    test('15. stores real task/workspace associations', async () => {
        const projectId = new TaskRepository(ctx.db).getById(task.taskId).projectId;
        ctx.db.prepare(`INSERT INTO workspaces (workspace_id, project_id, name, root_path, owner_id, session_id)
                        VALUES ('ws_cp000000000001', ?, 'cp', 'C:/tmp/cp', ?, 'sess-cp')`).run(projectId, OWNER);
        const cp = await store.create({
            checkpointId: 'checkpoint_linked',
            ownerId: OWNER,
            taskId: task.taskId,
            sessionId: 'sess-cp',
            workspaceId: 'ws_cp000000000001',
            status: 'running',
            state: { step: 2 }
        });
        assert.strictEqual(cp.taskId, task.taskId);
        assert.strictEqual(cp.workspaceId, 'ws_cp000000000001');
        assert.strictEqual(cp.sessionId, 'sess-cp');
        assert.strictEqual(cp.version, 1);
        assert.deepStrictEqual(cp.state, { step: 2 });
    });

    test('16. CAS update increments the version and reports conflicts', async () => {
        await store.create({ checkpointId: 'checkpoint_cas', ownerId: OWNER, taskId: task.taskId, status: 'running', state: { step: 1 } });
        const ok = await store.update('checkpoint_cas', { state: { step: 2 } }, 1);
        assert.strictEqual(ok.record.version, 2);
        assert.deepStrictEqual(ok.record.state, { step: 2 });

        const conflict = await store.update('checkpoint_cas', { state: { step: 3 } }, 1);
        assert.strictEqual(conflict.conflict, true);
        assert.strictEqual(conflict.current.version, 2);
        assert.deepStrictEqual(conflict.current.state, { step: 2 });
    });

    test('17. listByOwner is owner scoped and newest first', async () => {
        await store.create({ checkpointId: 'checkpoint_o1', ownerId: OWNER, taskId: task.taskId, status: 'running', state: { s: 1 } });
        await store.create({ checkpointId: 'checkpoint_o2', ownerId: 'someone_else', taskId: task.taskId, status: 'running', state: { s: 2 } });
        const mine = await store.listByOwner(OWNER);
        assert.deepStrictEqual(mine.map(c => c.checkpointId), ['checkpoint_o1']);
    });
});
