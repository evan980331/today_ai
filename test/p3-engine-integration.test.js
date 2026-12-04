// P3 integration: retrieval + budget inside the engine, snapshots and candidates.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');
const { ProjectMemoryService } = require('../src/services/memory/projectMemoryService');

const OWNER = 'owner_p3_int';
const PROJECT = 'proj_p3_int';

function seedTask(db, goal = 'implement retrieval') {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P3 integration' });
        return repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: PROJECT, ownerId: OWNER, title: 'Engine task', goal,
            status: 'pending', metadata: { prompt: goal, runtime: 'fake_runtime' }
        });
    }, { db });
}

function engineFor(db, handler, opts = {}) {
    const runtime = createFakeRuntime({ handler });
    return {
        runtime,
        engine: new TaskExecutionEngine({
            db,
            runtimes: new RuntimeRegistry([runtime]),
            workerId: opts.workerId || 'w1',
            contextLimit: opts.contextLimit || 2000,
            retryBackoffMs: 0
        })
    };
}

test.describe('P3 engine integration', () => {
    let ctx;
    let memories;
    test.beforeEach(() => {
        ctx = makeTempDb('p3int');
        memories = new ProjectMemoryService({ db: ctx.db });
    });
    test.afterEach(() => ctx.cleanup());

    test('1. project memory is injected into the worker prompt', async () => {
        delete process.env.DATABASE_URL;
        const task = seedTask(ctx.db);
        const verified = memories.create({
            ownerId: OWNER, projectId: PROJECT, category: 'architecture',
            title: 'Storage invariant', content: 'All core writes go to SQLite WAL.', importance: 5
        });
        memories.setStatus(verified.memoryId, OWNER, { status: 'verified', expectedVersion: verified.version });

        let seen = null;
        const { engine } = engineFor(ctx.db, async (c) => {
            seen = c.prompt;
            return { outcome: 'completed', result: 'done' };
        });
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const out = await engine.runOnce();
        assert.strictEqual(out.outcome, 'completed');
        assert.match(seen, /Storage invariant/);
        assert.match(seen, /verified\/architecture/);
    });

    test('2. the attempt persists a context snapshot with memory refs', async () => {
        const task = seedTask(ctx.db);
        const row = memories.create({ ownerId: OWNER, projectId: PROJECT, title: 'Fact A', content: 'value A' });
        const { engine } = engineFor(ctx.db, async () => ({ outcome: 'completed' }));
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        await engine.runOnce();

        const snapshot = ctx.db.prepare('SELECT * FROM session_snapshots WHERE task_id = ?').get(task.taskId);
        assert.ok(snapshot, 'a snapshot must be written for the attempt');
        const summary = JSON.parse(snapshot.summary_json);
        assert.strictEqual(summary.formatVersion, 1);
        assert.ok(summary.memoryRefs.includes(row.memoryId));
        assert.ok(summary.tokensUsed > 0);
    });

    test('3. the checkpoint records memory refs and context tokens', async () => {
        const task = seedTask(ctx.db);
        memories.create({ ownerId: OWNER, projectId: PROJECT, title: 'Fact B', content: 'value B' });
        const { engine } = engineFor(ctx.db, async () => ({ outcome: 'completed' }));
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        await engine.runOnce();
        const checkpoint = ctx.db.prepare('SELECT * FROM agent_checkpoints WHERE task_id = ?').get(task.taskId);
        const state = JSON.parse(checkpoint.state_payload_json);
        assert.ok(Array.isArray(state.memoryRefs));
        assert.ok(state.memoryRefs.length >= 1);
        assert.ok(state.contextTokens > 0);
    });

    test('4. worker-submitted knowledge becomes a candidate with provenance', async () => {
        const task = seedTask(ctx.db);
        const { engine } = engineFor(ctx.db, async () => ({
            outcome: 'completed',
            result: 'done',
            memoryCandidates: [
                { title: 'Learned during run', content: 'The retry path needs a lease heartbeat.', category: 'lesson', importance: 4 }
            ]
        }));
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        await engine.runOnce();

        const row = ctx.db.prepare('SELECT * FROM memory_entries WHERE title = ?').get('Learned during run');
        assert.ok(row, 'candidate memory must be stored');
        assert.strictEqual(row.status, 'candidate');
        assert.strictEqual(row.project_id, PROJECT);
        assert.strictEqual(row.task_id, task.taskId);
        const source = JSON.parse(row.source_json);
        assert.strictEqual(source.kind, 'worker');
        assert.ok(source.runId);
        assert.ok(source.sessionId);
    });

    test('5. malformed candidates are skipped without failing the task', async () => {
        const task = seedTask(ctx.db);
        const { engine } = engineFor(ctx.db, async () => ({
            outcome: 'completed',
            result: 'done',
            memoryCandidates: [{ title: '', content: 'no title' }, { title: 'ok title', content: '' }, null]
        }));
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const out = await engine.runOnce();
        assert.strictEqual(out.taskStatus, 'completed');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM memory_entries').get().c, 0);
    });

    test('6. two workers and two sessions share the same project memory', async () => {
        const t1 = seedTask(ctx.db, 'worker one task');
        const t2 = seedTask(ctx.db, 'worker two task');
        const shared = memories.create({
            ownerId: OWNER, projectId: PROJECT, category: 'decision',
            title: 'Shared decision', content: 'Never write to Neon directly.', importance: 5
        });
        memories.setStatus(shared.memoryId, OWNER, { status: 'verified', expectedVersion: shared.version });

        const prompts = [];
        const a = engineFor(ctx.db, async (c) => { prompts.push(c.prompt); return { outcome: 'completed' }; }, { workerId: 'wa' });
        const b = engineFor(ctx.db, async (c) => { prompts.push(c.prompt); return { outcome: 'completed' }; }, { workerId: 'wb' });
        a.engine.submit({ taskId: t1.taskId, ownerId: OWNER });
        b.engine.submit({ taskId: t2.taskId, ownerId: OWNER });
        await a.engine.runOnce();
        await b.engine.runOnce();

        assert.strictEqual(prompts.length, 2);
        for (const prompt of prompts) assert.match(prompt, /Shared decision/);
        const sessions = ctx.db.prepare('SELECT COUNT(DISTINCT session_id) c FROM session_snapshots').get().c;
        assert.strictEqual(sessions, 2);
        assert.strictEqual(memories.get(shared.memoryId, OWNER).status, 'verified');
    });

    test('7. a resumed attempt receives both the checkpoint brief and the memory', async () => {
        const task = seedTask(ctx.db, 'carry context forward');
        memories.create({ ownerId: OWNER, projectId: PROJECT, title: 'Durable fact', content: 'keep me' });
        let attempt = 0;
        const { engine } = engineFor(ctx.db, async (c) => {
            attempt++;
            if (attempt === 1) return { outcome: 'failed', error: { code: 'RUNTIME_FAILED', message: 'flaky', retryable: true } };
            return { outcome: 'completed', result: c.prompt };
        });
        engine.submit({ taskId: task.taskId, ownerId: OWNER, maxAttempts: 3 });
        await engine.runOnce();
        const second = await engine.runOnce();
        assert.strictEqual(second.outcome, 'completed');
        const result = ctx.db.prepare('SELECT result_summary FROM tasks WHERE task_id = ?').get(task.taskId).result_summary;
        assert.match(result, /Durable fact/);
        assert.match(result, /Previous attempt context/);
    });

    test('8. memory search stays project-scoped for the engine context', async () => {
        const task = seedTask(ctx.db);
        withUnitOfWork((repos) => repos.projects.ensure({ projectId: 'proj_other', name: 'Other' }), { db: ctx.db });
        memories.create({ ownerId: OWNER, projectId: 'proj_other', title: 'Other project secret', content: 'do not leak' });
        memories.create({ ownerId: OWNER, projectId: PROJECT, title: 'This project fact', content: 'visible' });

        let seen = null;
        const { engine } = engineFor(ctx.db, async (c) => { seen = c.prompt; return { outcome: 'completed' }; });
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        await engine.runOnce();
        assert.match(seen, /This project fact/);
        assert.doesNotMatch(seen, /Other project secret/);
    });
});
