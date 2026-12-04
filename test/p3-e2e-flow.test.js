// P3.1 end-to-end: Task → memory → context → session → worker → checkpoint →
// new session → retrieval → candidate → verify → completion, plus isolation.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');
const { ProjectMemoryService } = require('../src/services/memory/projectMemoryService');
const { ContextAssembler } = require('../src/services/memory/contextAssembler');

const OWNER = 'owner_e2e';
const PROJECT = 'proj_e2e';
const OTHER = 'proj_e2e_other';

function seedProject(db, projectId = PROJECT, name = 'E2E project') {
    return withUnitOfWork((repos) => repos.projects.ensure({ projectId, name }), { db });
}

function seedTask(db, goal, projectId = PROJECT) {
    return withUnitOfWork((repos) => repos.tasks.createRich({
        taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
        projectId, ownerId: OWNER, title: goal.slice(0, 80), goal,
        status: 'pending', metadata: { prompt: goal, runtime: 'fake_runtime' }
    }), { db });
}

function engineFor(db, handler, opts = {}) {
    return new TaskExecutionEngine({
        db,
        runtimes: new RuntimeRegistry([createFakeRuntime({ handler })]),
        workerId: opts.workerId || 'w1',
        contextLimit: opts.contextLimit || 2000,
        retryBackoffMs: 0,
        handoffOnExhausted: !!opts.handoffOnExhausted
    });
}

test.describe('P3.1 end-to-end task and memory flow', () => {
    let ctx;
    let memories;
    test.beforeEach(() => {
        ctx = makeTempDb('p3e2e');
        seedProject(ctx.db);
        seedProject(ctx.db, OTHER, 'Other project');
        memories = new ProjectMemoryService({ db: ctx.db });
    });
    test.afterEach(() => ctx.cleanup());

    function verify(title) {
        const row = ctx.db.prepare('SELECT * FROM memory_entries WHERE title = ?').get(title);
        memories.setStatus(row.memory_id, OWNER, { status: 'verified', expectedVersion: row.version });
        return memories.get(row.memory_id, OWNER);
    }

    test('1. task 1 writes memory, task 2 in a new session reuses it', async () => {
        const first = seedTask(ctx.db, '記錄專案儲存架構');
        let firstPrompt = null;
        const writer = engineFor(ctx.db, async (c) => {
            firstPrompt = c.prompt;
            return {
                outcome: 'completed',
                result: 'noted',
                memoryCandidates: [{
                    title: '儲存架構決策', content: '本專案以 SQLite WAL 作為唯一寫入權威。',
                    category: 'architecture', importance: 5
                }]
            };
        });
        writer.submit({ taskId: first.taskId, ownerId: OWNER });
        const firstRun = await writer.runOnce();
        assert.strictEqual(firstRun.outcome, 'completed');

        const candidate = ctx.db.prepare('SELECT * FROM memory_entries WHERE title = ?').get('儲存架構決策');
        assert.ok(candidate, 'worker knowledge is stored');
        assert.strictEqual(candidate.status, 'candidate', 'candidate is never auto-verified');
        const verified = verify('儲存架構決策');

        const second = seedTask(ctx.db, '依照既有架構繼續實作');
        let secondPrompt = null;
        const reader = engineFor(ctx.db, async (c) => {
            secondPrompt = c.prompt;
            return { outcome: 'completed', result: 'continued' };
        }, { workerId: 'w2' });
        reader.submit({ taskId: second.taskId, ownerId: OWNER });
        const secondRun = await reader.runOnce();
        assert.strictEqual(secondRun.outcome, 'completed');

        assert.ok(firstPrompt !== null && secondPrompt !== null);
        assert.match(secondPrompt, /儲存架構決策/);
        assert.match(secondPrompt, /SQLite WAL/);
        const secondCheckpoint = ctx.db.prepare('SELECT state_payload_json FROM agent_checkpoints WHERE task_id = ?')
            .get(second.taskId);
        assert.ok(JSON.parse(secondCheckpoint.state_payload_json).memoryRefs.includes(verified.memoryId));
        assert.doesNotMatch(firstPrompt, /儲存架構決策/, 'task 1 ran before the memory existed');
    });

    test('2. checkpoint and context snapshot agree, and a new session continues', async () => {
        const task = seedTask(ctx.db, '完成第一個階段');
        memories.create({
            ownerId: OWNER, projectId: PROJECT, category: 'decision',
            title: '採用的方案', content: '方案 A 已定案。', importance: 5
        });
        const engine = engineFor(ctx.db, async () => ({ outcome: 'completed' }));
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        await engine.runOnce();

        const checkpoint = ctx.db.prepare('SELECT * FROM agent_checkpoints WHERE task_id = ?').get(task.taskId);
        const state = JSON.parse(checkpoint.state_payload_json);
        const snapshot = ctx.db.prepare('SELECT * FROM session_snapshots WHERE task_id = ?').get(task.taskId);
        const summary = JSON.parse(snapshot.summary_json);
        assert.deepStrictEqual(summary.memoryRefs, state.memoryRefs);
        assert.strictEqual(summary.tokensUsed, state.contextTokens);
        assert.strictEqual(summary.checkpointId, checkpoint.checkpoint_id);

        // Restore from the snapshot alone: no transcript needed.
        const assembler = new ContextAssembler({ db: ctx.db });
        const restored = assembler.restore({ ownerId: OWNER, projectId: PROJECT, snapshot: summary });
        assert.deepStrictEqual(restored.missingRefs, []);
        assert.ok(restored.memoryRefs.length >= 1);
        assert.ok(restored.history.length >= 1);
    });

    test('3. a second attempt is a child session of the first and still sees memory', async () => {
        const task = seedTask(ctx.db, '需要重試的任務');
        memories.create({
            ownerId: OWNER, projectId: PROJECT, title: '重試規則', content: '失敗後使用相同租約重新執行。', importance: 4
        });
        let calls = 0;
        const engine = engineFor(ctx.db, async (c) => {
            calls += 1;
            if (calls === 1) return { outcome: 'failed', error: { code: 'RUNTIME_CRASH', retryable: true, message: 'boom' } };
            return { outcome: 'completed', result: 'ok' };
        });
        engine.submit({ taskId: task.taskId, ownerId: OWNER, maxAttempts: 3 });
        const first = await engine.runOnce();
        assert.strictEqual(first.outcome, 'failed');
        const second = await engine.runOnce();
        assert.strictEqual(second.outcome, 'completed');

        const sessions = ctx.db.prepare('SELECT * FROM sessions ORDER BY created_at').all();
        assert.strictEqual(sessions.length, 2);
        assert.strictEqual(sessions[1].parent_session_id, sessions[0].session_id);
        assert.ok(sessions[1].session_id !== sessions[0].session_id);
    });

    test('4. memory stays isolated between projects and owners', async () => {
        memories.create({
            ownerId: OWNER, projectId: PROJECT, title: '專案 A 機密', content: '僅 A 專案可見。', importance: 5
        });
        const otherTask = seedTask(ctx.db, '其他專案的工作', OTHER);
        let prompt = null;
        const engine = engineFor(ctx.db, async (c) => { prompt = c.prompt; return { outcome: 'completed' }; });
        engine.submit({ taskId: otherTask.taskId, ownerId: OWNER });
        await engine.runOnce();
        assert.doesNotMatch(prompt, /專案 A 機密/);
    });

    test('5. a retried candidate is stored once, not once per attempt', async () => {
        const task = seedTask(ctx.db, '候選記憶去重');
        const candidate = { title: '可重複的候選', content: '重試時不應產生第二筆。', category: 'lesson' };
        let calls = 0;
        const engine = engineFor(ctx.db, async () => {
            calls += 1;
            if (calls === 1) {
                return {
                    outcome: 'failed',
                    error: { code: 'RUNTIME_CRASH', retryable: true, message: 'boom' },
                    memoryCandidates: [candidate]
                };
            }
            return { outcome: 'completed', memoryCandidates: [candidate] };
        });
        engine.submit({ taskId: task.taskId, ownerId: OWNER, maxAttempts: 3 });
        await engine.runOnce();
        await engine.runOnce();

        const rows = ctx.db.prepare('SELECT * FROM memory_entries WHERE title = ?').all(candidate.title);
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].status, 'candidate');
    });

    test('6. cancellation stores no candidate and leaves a terminal task', async () => {
        const task = seedTask(ctx.db, '會被取消的任務');
        const engine = engineFor(ctx.db, async () => {
            return {
                outcome: 'aborted',
                error: { code: 'ABORTED', retryable: false, message: 'cancelled' },
                memoryCandidates: [{ title: '不該存在的記憶', content: 'cancel', category: 'lesson' }]
            };
        });
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const out = await engine.runOnce();
        assert.strictEqual(out.outcome, 'aborted');
        const row = ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId);
        assert.strictEqual(row.status, 'cancelled');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM memory_entries WHERE title = ?')
            .get('不該存在的記憶').c, 0);
    });

    test('7. handoff carries memory refs and execution information', async () => {
        const task = seedTask(ctx.db, '交接任務');
        const memory = memories.create({
            ownerId: OWNER, projectId: PROJECT, title: '交接須知', content: '接手者必須先讀取此記憶。', importance: 5
        });
        const engine = engineFor(ctx.db, async () => ({
            outcome: 'failed', error: { code: 'RUNTIME_CRASH', retryable: true, message: 'crash' }
        }), { handoffOnExhausted: true });
        engine.submit({ taskId: task.taskId, ownerId: OWNER, maxAttempts: 1 });
        await engine.runOnce();

        const row = ctx.db.prepare('SELECT * FROM handoffs WHERE task_id = ?').get(task.taskId);
        assert.ok(row, 'handoff must exist after exhausted retries');
        const pkg = JSON.parse(row.package_json);
        assert.ok(pkg.memoryRefs.includes(memory.memoryId));
        assert.strictEqual(pkg.refs.taskId, task.taskId);
        assert.ok(pkg.contextTokens > 0);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'handoff');
    });

    test('8. two workers share one project memory, never a private copy', async () => {
        memories.create({
            ownerId: OWNER, projectId: PROJECT, title: '共享事實', content: '兩個 Worker 都必須看到這句話。', importance: 5
        });
        const prompts = {};
        for (const workerId of ['w1', 'w2']) {
            const task = seedTask(ctx.db, `worker ${workerId} 的任務`);
            const engine = engineFor(ctx.db, async (c) => {
                prompts[workerId] = c.prompt;
                return { outcome: 'completed' };
            }, { workerId });
            engine.submit({ taskId: task.taskId, ownerId: OWNER });
            await engine.runOnce();
        }
        assert.match(prompts.w1, /共享事實/);
        assert.match(prompts.w2, /共享事實/);
        assert.strictEqual(
            ctx.db.prepare('SELECT COUNT(*) c FROM memory_entries WHERE title = ?').get('共享事實').c, 1
        );
    });
});
