// P1.5-D: startup recovery, minimal resume, and hard-crash recovery.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDb } = require('./helpers/p15TestDb');
const { repositoriesFor } = require('../src/db/sqliteUnitOfWork');
const {
    recoverInterruptedSqliteTasks,
    resumeTask,
    listRecoverableTasks,
    INTERRUPTED_REASON
} = require('../src/services/sqliteRecoveryService');
const { CODES, isDomainError } = require('../src/services/domainErrors');

const OWNER = 'owner_p15_recovery';
const TASK = `task_${'f'.repeat(24)}`;

function seedInterrupted(ctx, { workspaceId = 'ws_recovery0000001', rootPath = null, taskId = TASK, ownerId = OWNER } = {}) {
    const repos = repositoriesFor(ctx.db);
    const project = repos.projects.ensure({ projectId: 'proj_recovery00001', name: 'Recovery project' });
    const ws = repos.workspaces.ensure({
        workspaceId,
        projectId: project.projectId,
        name: 'recovery ws',
        rootPath: rootPath || ctx.dir,
        ownerId,
        sessionId: 'sess-recovery'
    });
    const task = repos.tasks.createRich({
        taskId,
        projectId: project.projectId,
        workspaceId: ws.workspaceId,
        ownerId,
        title: 'Interrupted',
        goal: 'resume me'
    });
    repos.tasks.updateCas({ taskId, ownerId, expected: { expectedStatus: 'pending' }, patch: { status: 'running' } });
    const session = repos.sessions.ensure({ projectId: project.projectId, workspaceId: ws.workspaceId });
    const run = repos.runs.create({ taskId, workspaceId: ws.workspaceId, workerId: 'test_worker' });
    repos.sessions.attachRun(session.sessionId, run.runId);
    return { repos, project, ws, task, session, run };
}

test.describe('P1.5 process restart recovery', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('recovery'); });
    test.afterEach(() => ctx.cleanup());

    test('1. closes orphaned runs and blocks the task with audit events', () => {
        const seeded = seedInterrupted(ctx);
        const summary = recoverInterruptedSqliteTasks({ db: ctx.db });

        assert.strictEqual(summary.interruptedRuns, 1);
        assert.strictEqual(summary.markedBlocked, 1);
        assert.deepStrictEqual(summary.resumable.map(r => r.taskId), [TASK]);

        const run = seeded.repos.runs.getById(seeded.run.runId);
        assert.strictEqual(run.status, 'failed');
        assert.strictEqual(run.failureReason, INTERRUPTED_REASON);
        assert.ok(run.completedAt, 'failed run must record completed_at');

        const task = seeded.repos.tasks.getById(TASK);
        assert.strictEqual(task.status, 'blocked');
        assert.ok(task.errorSummary.includes('restart'));

        const events = seeded.repos.events.listByTask(TASK).map(e => e.eventType);
        assert.ok(events.includes('task_run_interrupted'));
        assert.ok(events.includes('recovery_blocked'));
        assert.ok(events.includes('recovery_assessed'));
    });

    test('2. recovery is idempotent and never duplicates audit data', () => {
        const seeded = seedInterrupted(ctx);
        recoverInterruptedSqliteTasks({ db: ctx.db });
        const eventsAfterFirst = seeded.repos.events.listByTask(TASK).length;
        const outboxAfterFirst = ctx.db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c;

        const second = recoverInterruptedSqliteTasks({ db: ctx.db });
        assert.strictEqual(second.interruptedRuns, 0);
        assert.strictEqual(second.markedBlocked, 0);
        assert.strictEqual(seeded.repos.events.listByTask(TASK).length, eventsAfterFirst);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c, outboxAfterFirst);
    });

    test('3. resume creates a new attempt and keeps the failed one', () => {
        const seeded = seedInterrupted(ctx);
        recoverInterruptedSqliteTasks({ db: ctx.db });

        const resumed = resumeTask({ taskId: TASK, ownerId: OWNER, db: ctx.db });
        assert.strictEqual(resumed.resumed, true);
        assert.strictEqual(resumed.previousRunId, seeded.run.runId);
        assert.strictEqual(resumed.run.attemptNumber, 2);
        assert.strictEqual(resumed.task.status, 'running');

        const runs = seeded.repos.runs.listByTask(TASK);
        assert.strictEqual(runs.length, 2);
        assert.strictEqual(runs[0].status, 'failed', 'history of the failed attempt is preserved');
        assert.strictEqual(runs[1].status, 'running');

        assert.strictEqual(seeded.repos.sessions.getSessionsForRun(resumed.run.runId).length, 1);
        const events = seeded.repos.events.listByTask(TASK).map(e => e.eventType);
        assert.ok(events.includes('task_resumed'));
        // The seeded attempt was written directly (no event); resume emits its own.
        assert.strictEqual(events.filter(e => e === 'task_run_started').length, 1);
    });

    test('4. resuming a running task is rejected (no double execution)', () => {
        seedInterrupted(ctx);
        recoverInterruptedSqliteTasks({ db: ctx.db });
        resumeTask({ taskId: TASK, ownerId: OWNER, db: ctx.db });
        assert.throws(
            () => resumeTask({ taskId: TASK, ownerId: OWNER, db: ctx.db }),
            (err) => isDomainError(err) && err.code === CODES.CONFLICT
        );
    });

    test('5. a task without a prior attempt is not resumable', () => {
        const repos = repositoriesFor(ctx.db);
        const project = repos.projects.ensure({ projectId: 'proj_noattempt0001', name: 'No attempt' });
        repos.tasks.createRich({
            taskId: `task_${'1'.repeat(24)}`, projectId: project.projectId, ownerId: OWNER, title: 'x', goal: 'y'
        });
        repos.tasks.updateCas({ taskId: `task_${'1'.repeat(24)}`, ownerId: OWNER, expected: { expectedStatus: 'pending' }, patch: { status: 'running' } });
        recoverInterruptedSqliteTasks({ db: ctx.db });
        assert.throws(
            () => resumeTask({ taskId: `task_${'1'.repeat(24)}`, ownerId: OWNER, db: ctx.db }),
            (err) => isDomainError(err) && /no execution attempt/.test(err.message)
        );
    });

    test('6. a missing workspace is refused with an audit record', () => {
        const missing = path.join(ctx.dir, 'workspace-that-was-deleted');
        const seeded = seedInterrupted(ctx, { workspaceId: 'ws_recovery0000002', rootPath: missing });
        const summary = recoverInterruptedSqliteTasks({ db: ctx.db });
        assert.deepStrictEqual(summary.nonResumable.map(r => r.reason), ['workspace_path_missing']);

        assert.throws(
            () => resumeTask({ taskId: TASK, ownerId: OWNER, db: ctx.db }),
            (err) => isDomainError(err) && err.code === CODES.RECOVERY && /workspace_path_missing/.test(err.message)
        );
        const events = seeded.repos.events.listByTask(TASK).map(e => e.eventType);
        assert.ok(events.includes('recovery_resume_refused'));

        const candidates = listRecoverableTasks(OWNER, { db: ctx.db });
        assert.strictEqual(candidates.length, 1);
        assert.strictEqual(candidates[0].resumable, false);
    });
});

test.describe('P1.5 hard crash recovery (child process)', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('crash'); });
    test.afterEach(() => ctx.cleanup());

    test('7. a killed worker leaves recoverable state that can be resumed', () => {
        const fixture = path.join(__dirname, 'fixtures', 'p15-crash-writer.js');
        const crash = spawnSync(process.execPath, [fixture, ctx.dbPath, OWNER, ctx.dir], { encoding: 'utf8' });
        assert.strictEqual(crash.status, 1, `child must die by hard exit, stderr=${crash.stderr}`);
        const written = JSON.parse(crash.stdout.trim().split('\n')[0]);
        assert.ok(written.taskId && written.runId && written.checkpointId);

        const repos = repositoriesFor(ctx.db);
        assert.strictEqual(repos.runs.getById(written.runId).status, 'running', 'crash leaves the run dangling');

        const summary = recoverInterruptedSqliteTasks({ db: ctx.db });
        assert.strictEqual(summary.interruptedRuns, 1);
        assert.strictEqual(summary.markedBlocked, 1);

        const checkpoint = repos.agentCheckpoints.getById(written.checkpointId);
        assert.ok(checkpoint, 'checkpoint written before the crash must survive');
        assert.deepStrictEqual(checkpoint.state, { step: 3, partialOutput: 'half a plan' });
        assert.strictEqual(checkpoint.runId, written.runId);

        const resumed = resumeTask({ taskId: written.taskId, ownerId: OWNER, db: ctx.db });
        assert.strictEqual(resumed.task.status, 'running');
        assert.strictEqual(resumed.run.attemptNumber, 2);
        assert.strictEqual(repos.tasks.getById(written.taskId).status, 'running');

        const tasks = ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c;
        assert.strictEqual(tasks, 1, 'resume must not create a second task');
        assert.strictEqual(repos.agentCheckpoints.getById(written.checkpointId).version, 1, 'checkpoint history is not overwritten');
        assert.ok(repos.events.listByTask(written.taskId).length >= 4);

        // Session survival across the restart.
        const sessions = repos.sessions.getSessionsForRun(written.runId);
        assert.strictEqual(sessions.length, 1);
        assert.ok(fs.existsSync(ctx.dbPath));
    });
});
