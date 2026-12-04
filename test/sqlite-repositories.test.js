/**
 * SQLite Repository Unit and Integration Tests (P1 Batch 2)
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { openDatabase } = require('../src/db/sqliteDb');
const { runMigrations } = require('../src/db/sqliteMigrator');
const {
    ProjectRepository,
    WorkspaceRepository,
    TaskRepository,
    TaskRunRepository,
    TaskEventRepository,
    SessionRepository,
    CheckpointRepository,
    SyncOutboxRepository
} = require('../src/db/sqliteRepositories');

describe('P1 SQLite Repositories', () => {
    let db;
    let projRepo, wsRepo, taskRepo, runRepo, eventRepo, sessRepo, cpRepo, outboxRepo;

    beforeEach(() => {
        db = openDatabase(':memory:');
        runMigrations(db);

        projRepo = new ProjectRepository(db);
        wsRepo = new WorkspaceRepository(db);
        taskRepo = new TaskRepository(db);
        runRepo = new TaskRunRepository(db);
        eventRepo = new TaskEventRepository(db);
        sessRepo = new SessionRepository(db);
        cpRepo = new CheckpointRepository(db);
        outboxRepo = new SyncOutboxRepository(db);
    });

    afterEach(() => {
        if (db && db.open) {
            db.close();
        }
    });

    it('1. should create and list projects and workspaces', () => {
        const proj = projRepo.create({ name: 'Admission AI', description: 'Student admission platform' });
        assert.ok(proj.projectId.startsWith('proj_'));
        assert.strictEqual(proj.name, 'Admission AI');

        const ws = wsRepo.create({
            projectId: proj.projectId,
            name: 'main-repo',
            rootPath: 'D:\\projects\\admission-ai',
            gitBranch: 'main'
        });
        assert.ok(ws.workspaceId.startsWith('ws_'));
        assert.strictEqual(ws.projectId, proj.projectId);

        const list = wsRepo.listByProject(proj.projectId);
        assert.strictEqual(list.length, 1);
        assert.strictEqual(list[0].workspaceId, ws.workspaceId);
    });

    it('2. should manage Task lifecycle and dependencies', () => {
        const proj = projRepo.create({ name: 'Task Lifecycle Proj' });
        const task1 = taskRepo.create({
            projectId: proj.projectId,
            ownerId: 'owner_1',
            title: 'Audit crawler',
            goal: 'Find missing quota field'
        });
        assert.strictEqual(task1.status, 'pending');

        const updated = taskRepo.updateStatus(task1.taskId, 'running');
        assert.strictEqual(updated.status, 'running');

        const task2 = taskRepo.create({
            projectId: proj.projectId,
            ownerId: 'owner_1',
            title: 'Fix crawler',
            goal: 'Implement patch'
        });

        taskRepo.addDependency(task2.taskId, task1.taskId, 'finish_to_start');
        const deps = taskRepo.getDependencies(task2.taskId);
        assert.strictEqual(deps.length, 1);
        assert.strictEqual(deps[0].depends_on_task_id, task1.taskId);
    });

    it('3. should create multiple TaskRuns with auto-incrementing attempt numbers', () => {
        const proj = projRepo.create({ name: 'Runs Proj' });
        const task = taskRepo.create({ projectId: proj.projectId, ownerId: 'u1', title: 'T1', goal: 'G1' });

        const run1 = runRepo.create({ taskId: task.taskId });
        assert.strictEqual(run1.attemptNumber, 1);
        assert.strictEqual(run1.status, 'running');

        runRepo.updateStatus(run1.runId, 'failed', { failureReason: 'Timeout on crawler' });
        const updatedRun1 = runRepo.getById(run1.runId);
        assert.strictEqual(updatedRun1.status, 'failed');
        assert.strictEqual(updatedRun1.failureReason, 'Timeout on crawler');

        const run2 = runRepo.create({ taskId: task.taskId });
        assert.strictEqual(run2.attemptNumber, 2);

        const allRuns = runRepo.listByTask(task.taskId);
        assert.strictEqual(allRuns.length, 2);
    });

    it('4. should append task events without mutation', () => {
        const proj = projRepo.create({ name: 'Events Proj' });
        const task = taskRepo.create({ projectId: proj.projectId, ownerId: 'u1', title: 'T1', goal: 'G1' });

        eventRepo.append({ taskId: task.taskId, eventType: 'state_change', payload: { from: 'pending', to: 'running' } });
        eventRepo.append({ taskId: task.taskId, eventType: 'tool_call', payload: { tool: 'filesystem_read' } });

        const events = eventRepo.listByTask(task.taskId);
        assert.strictEqual(events.length, 2);
        assert.strictEqual(events[0].eventType, 'state_change');
        assert.strictEqual(events[1].eventType, 'tool_call');
    });

    it('5. should support M:N TaskRun and Session associations', () => {
        const proj = projRepo.create({ name: 'Session Proj' });
        const task = taskRepo.create({ projectId: proj.projectId, ownerId: 'u1', title: 'T1', goal: 'G1' });
        const run = runRepo.create({ taskId: task.taskId });

        const sess1 = sessRepo.create({ projectId: proj.projectId });
        const sess2 = sessRepo.create({ projectId: proj.projectId });

        sessRepo.attachRun(sess1.sessionId, run.runId, 'attached');
        sessRepo.attachRun(sess2.sessionId, run.runId, 'inspected');

        const sess1Runs = sessRepo.getRunsForSession(sess1.sessionId);
        assert.strictEqual(sess1Runs.length, 1);
        assert.strictEqual(sess1Runs[0].run_id, run.runId);
        assert.strictEqual(sess1Runs[0].relationship_type, 'attached');
    });

    it('6. should enforce Checkpoint CAS concurrency rules', () => {
        const proj = projRepo.create({ name: 'CAS Proj' });
        const task = taskRepo.create({ projectId: proj.projectId, ownerId: 'u1', title: 'T1', goal: 'G1' });

        const cp = cpRepo.create({
            taskId: task.taskId,
            status: 'running',
            state: { progress: 20 }
        });
        assert.strictEqual(cp.version, 1);

        // Valid CAS update
        const update1 = cpRepo.updateCas(cp.checkpointId, { state: { progress: 50 } }, 1);
        assert.ok(update1.record);
        assert.strictEqual(update1.record.version, 2);
        assert.strictEqual(update1.record.state.progress, 50);

        // Stale CAS update (still expecting version 1)
        const update2 = cpRepo.updateCas(cp.checkpointId, { state: { progress: 80 } }, 1);
        assert.strictEqual(update2.conflict, true);
        assert.strictEqual(update2.current.version, 2);
    });

    it('7. should enqueue sync outbox records in transactional flow', () => {
        const out = outboxRepo.enqueue({
            entityType: 'task',
            entityId: 'task_123',
            operation: 'INSERT',
            payload: { title: 'New Task' }
        });
        assert.strictEqual(out.status, 'pending');

        const pending = outboxRepo.listPending();
        assert.strictEqual(pending.length, 1);
        assert.strictEqual(pending[0].entity_type, 'task');
    });
});
