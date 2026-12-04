// P2: SessionManager, checkpoint contract and HandoffManager.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { SessionManager } = require('../src/services/engine/sessionManager');
const { HandoffManager, buildHandoffPackage } = require('../src/services/engine/handoffManager');
const {
    normalizeCheckpointState, isResumableCheckpoint, summarizeCheckpointForPrompt, CHECKPOINT_FORMAT_VERSION
} = require('../src/services/engine/checkpointState');
const { AgentCheckpointService } = require('../src/services/agentCheckpointService');
const { SqliteCheckpointStore } = require('../src/services/sqliteStorageAdapters');

const OWNER = 'owner_p2_session';
const PROJECT = 'proj_p2_session';

function seedTask(db, { status = 'pending' } = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P2 session' });
        return repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: PROJECT,
            ownerId: OWNER,
            title: 'Session task',
            goal: 'Carry the work across sessions',
            status,
            metadata: { prompt: 'goal', runtime: 'fake_runtime' }
        });
    }, { db });
}

test.describe('P2 sessions, checkpoints and handoffs', () => {
    let ctx;
    let sessions;
    let handoffs;
    test.beforeEach(() => {
        ctx = makeTempDb('p2s');
        withUnitOfWork((repos) => repos.projects.ensure({ projectId: PROJECT, name: 'P2 session' }), { db: ctx.db });
        sessions = new SessionManager({ db: ctx.db });
        handoffs = new HandoffManager({ db: ctx.db });
    });
    test.afterEach(() => ctx.cleanup());

    test('1. session lifecycle create → active → paused → active → completed', () => {
        const created = sessions.create({ projectId: PROJECT });
        assert.strictEqual(created.status, 'created');
        assert.strictEqual(sessions.start(created.sessionId).status, 'active');
        assert.strictEqual(sessions.pause(created.sessionId, { reason: 'operator' }).status, 'paused');
        assert.strictEqual(sessions.resume(created.sessionId).status, 'active');
        const done = sessions.complete(created.sessionId);
        assert.strictEqual(done.status, 'completed');
        assert.strictEqual(done.endedReason, 'task_finished');
        assert.throws(() => sessions.start(created.sessionId), (err) => err.code === 'CONFLICT');
    });

    test('2. destroying a session keeps its runs and snapshots (no row deletion)', () => {
        const task = seedTask(ctx.db);
        const session = sessions.create({ projectId: PROJECT });
        sessions.start(session.sessionId);
        const run = withUnitOfWork((repos) => repos.runs.create({
            taskId: task.taskId, workerId: 'w1'
        }), { db: ctx.db });
        sessions.attachRun(session.sessionId, run.runId);
        sessions.createSnapshot({
            sessionId: session.sessionId,
            taskId: task.taskId,
            runId: run.runId,
            summary: { note: 'bounded context snapshot' }
        });
        sessions.destroy(session.sessionId, { reason: 'worker_gone' });

        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM sessions').get().c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM session_snapshots').get().c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_run_sessions').get().c, 1);
        assert.strictEqual(sessions.listSnapshots(session.sessionId).length, 1);
    });

    test('3. context budget drives rollover into a new child session', () => {
        const task = seedTask(ctx.db);
        const first = sessions.create({ projectId: PROJECT, contextLimitTokens: 1000 });
        sessions.start(first.sessionId);
        sessions.recordUsage(first.sessionId, 900, { taskId: task.taskId });
        assert.strictEqual(sessions.needsRollover(first.sessionId), true);

        const rolled = sessions.rollover({
            sessionId: first.sessionId,
            taskId: task.taskId,
            summary: { reason: 'budget' },
            contextLimitTokens: 1000
        });
        assert.strictEqual(rolled.previous.status, 'completed');
        assert.strictEqual(rolled.session.status, 'created');
        assert.strictEqual(rolled.session.parentSessionId, first.sessionId);
        assert.strictEqual(rolled.session.contextUsedTokens, 0);
        assert.strictEqual(rolled.snapshot.tokensUsed, 900);
        // The Task itself is untouched by a context rollover.
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'pending');
    });

    test('4. unknown limits never fabricate a rollover', () => {
        const session = sessions.create({ projectId: PROJECT, contextLimitTokens: 0 });
        sessions.start(session.sessionId);
        sessions.recordUsage(session.sessionId, 500000);
        assert.strictEqual(sessions.needsRollover(session.sessionId), false);
    });

    test('5. checkpoint state is versioned, validated and resumable', () => {
        const state = normalizeCheckpointState({
            taskGoal: 'Ship P2',
            remainingWork: ['wire queue', 'write tests'],
            progress: { phase: 'executing', step: 2, total: 5 },
            refs: { taskId: 'task_x' }
        });
        assert.strictEqual(state.formatVersion, CHECKPOINT_FORMAT_VERSION);
        assert.strictEqual(isResumableCheckpoint(state), true);

        const vague = normalizeCheckpointState({ taskGoal: 'Ship P2' });
        assert.strictEqual(isResumableCheckpoint(vague), false);

        const brief = summarizeCheckpointForPrompt(state);
        assert.match(brief, /Ship P2/);
        assert.match(brief, /wire queue/);
        assert.match(brief, /executing \(2\/5\)/);

        assert.throws(() => normalizeCheckpointState({ completedWork: 'not-an-array' }), (err) => err.code === 'VALIDATION_ERROR');
        assert.throws(() => normalizeCheckpointState(null), (err) => err.code === 'VALIDATION_ERROR');
    });

    test('6. checkpoint CAS rejects a stale writer', async () => {
        const service = new AgentCheckpointService(new SqliteCheckpointStore(ctx.db));
        const created = await service.create({
            ownerId: OWNER,
            state: normalizeCheckpointState({ taskGoal: 'Resume me', remainingWork: ['step 2'] })
        });
        const updated = await service.update(created.checkpointId, OWNER, {
            expectedVersion: created.version,
            state: { ...created.state, remainingWork: ['step 3'] }
        });
        assert.strictEqual(updated.version, 2);
        await assert.rejects(
            () => service.update(created.checkpointId, OWNER, { expectedVersion: 1, state: created.state }),
            (err) => err.code === 'CHECKPOINT_CONFLICT'
        );
    });

    test('7. handoff package requires a goal and drops unknown fields', () => {
        assert.throws(() => buildHandoffPackage({}), (err) => err.code === 'VALIDATION_ERROR');
        assert.throws(() => buildHandoffPackage({ taskGoal: 'x', completedWork: 'nope' }), (err) => err.code === 'VALIDATION_ERROR');
        const pkg = buildHandoffPackage({
            taskGoal: 'Take over',
            remainingWork: ['finish tests'],
            refs: { runId: 'run_1' },
            secret: 'must not survive'
        });
        assert.strictEqual(pkg.taskGoal, 'Take over');
        assert.deepStrictEqual(pkg.remainingWork, ['finish tests']);
        assert.strictEqual(pkg.secret, undefined);
        assert.strictEqual(pkg.refs.runId, 'run_1');
    });

    test('8. handoff create/accept/complete is durable and task-state aware', () => {
        const task = seedTask(ctx.db);
        const checkpoint = withUnitOfWork((repos) => repos.agentCheckpoints.create({
            ownerId: OWNER, taskId: task.taskId, status: 'running',
            state: { taskGoal: 'Take over', remainingWork: ['finish'] }
        }), { db: ctx.db });

        const created = handoffs.create({
            taskId: task.taskId,
            fromWorkerId: 'w1',
            direction: 'worker_to_worker',
            reason: 'worker_crashed',
            packageData: buildHandoffPackage({
                taskGoal: 'Take over',
                remainingWork: ['finish'],
                refs: { checkpointId: checkpoint.checkpointId }
            })
        });
        assert.strictEqual(created.status, 'pending');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'handoff');

        const accepted = handoffs.accept(created.handoffId, { workerId: 'w2' });
        assert.strictEqual(accepted.status, 'accepted');
        assert.strictEqual(accepted.toWorkerId, 'w2');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'running');

        const done = handoffs.complete(created.handoffId, { resultSummary: 'finished' });
        assert.strictEqual(done.status, 'completed');
        assert.throws(() => handoffs.accept(created.handoffId, { workerId: 'w3' }), (err) => err.code === 'CONFLICT');
    });

    test('9. a second worker cannot steal an accepted handoff', () => {
        const task = seedTask(ctx.db);
        const created = handoffs.create({
            taskId: task.taskId,
            fromWorkerId: 'w1',
            toWorkerId: 'w2',
            packageData: { taskGoal: 'Take over' }
        });
        assert.throws(() => handoffs.accept(created.handoffId, { workerId: 'w3' }), (err) => err.code === 'CONFLICT');
        assert.strictEqual(handoffs.listPendingForWorker('w3').length, 0);
        assert.strictEqual(handoffs.listPendingForWorker('w2').length, 1);
    });

    test('10. handoff brief renders the information the next worker needs', () => {
        const brief = handoffs.renderBrief({
            taskGoal: 'Finish P2',
            completedWork: ['queue'],
            remainingWork: ['handoff'],
            decisions: ['SQLite is the queue'],
            changedFiles: ['src/services/engine/executionQueue.js'],
            tests: ['10/10 pass'],
            refs: { checkpointId: 'checkpoint_1' }
        });
        assert.match(brief, /Goal: Finish P2/);
        assert.match(brief, /Remaining:/);
        assert.match(brief, /checkpoint_1/);
        assert.match(brief, /SQLite is the queue/);
    });
});
