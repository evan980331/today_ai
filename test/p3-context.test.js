// P3: token estimators, context budget and six-stage degradation.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const {
    ContextBudgetManager, TokenEstimatorRegistry, estimateTokensDefault, buildContextSnapshot
} = require('../src/services/memory/contextBudget');
const { ContextAssembler } = require('../src/services/memory/contextAssembler');
const { ProjectMemoryService } = require('../src/services/memory/projectMemoryService');
const { SessionManager } = require('../src/services/engine/sessionManager');

const OWNER = 'owner_p3_ctx';
const PROJECT = 'proj_p3_ctx';

test.describe('P3 context budget', () => {
    test('1. the default estimator is CJK-aware and pluggable', () => {
        const cjk = estimateTokensDefault('這是一段中文測試');
        const latin = estimateTokensDefault('this is a latin test');
        assert.ok(cjk >= 8, `CJK should be ~1 token/char, got ${cjk}`);
        assert.ok(latin <= 8, `latin should be ~1 token/4 chars, got ${latin}`);
        const registry = new TokenEstimatorRegistry();
        registry.register('double', (t) => String(t || '').length * 2);
        assert.deepStrictEqual(registry.list().sort(), ['default', 'double']);
        assert.strictEqual(registry.get('double')('abc'), 6);
        assert.throws(() => registry.get('missing'), (e) => e.code === 'VALIDATION_ERROR');
    });

    test('2. allocations normalize and section budgets cover the limit', () => {
        const manager = new ContextBudgetManager({ limit: 1000, allocation: { system: 1, memory: 1, task: 1, history: 1, toolOutput: 1 } });
        const budgets = manager.sectionBudget();
        assert.strictEqual(Object.values(budgets).reduce((a, b) => a + b, 0), 1000);
        assert.strictEqual(budgets.system, 200);
    });

    test('3. measure reports per-section usage and remaining budget', () => {
        const manager = new ContextBudgetManager({ limit: 500 });
        const m = manager.measure({ system: 's', task: 't'.repeat(40), memories: [{ title: 'a', content: 'b' }] });
        assert.strictEqual(m.limit, 500);
        assert.ok(m.total > 0);
        assert.ok(m.remaining < 500);
        assert.strictEqual(m.withinBudget, true);
    });

    test('4. stage 1 drops duplicate history and memory entries', () => {
        const manager = new ContextBudgetManager({ limit: 60 });
        const out = manager.degrade({
            task: 'task',
            history: ['same', 'same', 'same'],
            memories: [{ memoryId: 'm1', title: 't', content: 'c' }, { memoryId: 'm1', title: 't', content: 'c' }]
        });
        assert.ok(out.stagesApplied.includes('drop_redundant'));
        assert.strictEqual(out.context.history.length, 1);
        assert.strictEqual(out.context.memories.length, 1);
    });

    test('5. stage 2 compresses oversized tool output with head and tail', () => {
        const manager = new ContextBudgetManager({ limit: 100 });
        const out = manager.degrade({ task: 't', toolOutput: ['x'.repeat(5000)] }, { maxToolChars: 200 });
        assert.ok(out.stagesApplied.includes('compress_tool_output'));
        const text = String(out.context.toolOutput[0]);
        assert.match(text, /compressed/);
        assert.ok(text.length < 5000);
    });

    test('6. stage 3 summarises old turns and keeps recent ones', () => {
        const manager = new ContextBudgetManager({ limit: 80 });
        const history = Array.from({ length: 10 }, (_, i) => `turn ${i} ${'y'.repeat(30)}`);
        const out = manager.degrade({ task: 't', history }, { summarize: (old) => `[summary ${old.length}]` });
        assert.ok(out.stagesApplied.includes('summarize_history'));
        assert.match(String(out.context.history[0]), /summary/);
        assert.ok(out.context.history.length <= 6);
    });

    test('7. stage 4 asks retrieval for a memory section within its budget', () => {
        const manager = new ContextBudgetManager({ limit: 60 });
        let calledWith = null;
        const out = manager.degrade({
            task: 't'.repeat(200),
            memories: Array.from({ length: 20 }, (_, i) => ({ memoryId: `m${i}`, title: 'x', content: 'y'.repeat(80) }))
        }, {
            retrieveMemory: ({ tokenBudget }) => {
                calledWith = tokenBudget;
                return [{ memoryId: 'only', title: 'kept', content: 'small' }];
            }
        });
        assert.ok(calledWith > 0);
        assert.ok(out.stagesApplied.includes('retrieve_memory'));
        assert.deepStrictEqual(out.context.memories.map(m => m.memoryId), ['only']);
    });

    test('8. stage 5 rolls over the session and records the snapshot', () => {
        const manager = new ContextBudgetManager({ limit: 40 });
        let rolled = null;
        const out = manager.degrade({ task: 't'.repeat(400), history: ['a', 'b', 'c'] }, {
            rollover: ({ reason }) => {
                rolled = reason;
                return { snapshotId: 'snap_1', sessionId: 'sess_2' };
            }
        });
        assert.strictEqual(rolled, 'context_budget');
        assert.ok(out.stagesApplied.includes('checkpoint_rollover'));
        assert.ok(out.actions.some(a => a.stage === 'checkpoint_rollover' && a.snapshotId === 'snap_1'));
    });

    test('9. stage 6 splits or hands off when nothing else fits', () => {
        const manager = new ContextBudgetManager({ limit: 20 });
        let split = null;
        const out = manager.degrade({ task: 'z'.repeat(1000) }, {
            splitTask: ({ tokens }) => {
                split = tokens;
                return { handoffId: 'handoff_1' };
            }
        });
        assert.ok(split > 0);
        assert.ok(out.stagesApplied.includes('split_or_handoff'));
        assert.ok(!out.measurement.withinBudget);
        assert.strictEqual(out.snapshot.withinBudget, false);
    });

    test('10. snapshots reuse the P2 shape and link checkpoint/handoff refs', () => {
        const snap = buildContextSnapshot({
            task: { taskId: 'task_1', goal: 'goal' },
            run: { runId: 'run_1' },
            session: { sessionId: 'sess_1' },
            checkpoint: { checkpointId: 'chk_1', state: { completedWork: ['a'], remainingWork: ['b'], decisions: ['d'], artifacts: ['f.js'] } },
            context: { memoryRefs: ['mem_1'], tokensUsed: 42, contextLimit: 100, stagesApplied: ['summarize_history'] },
            suggestions: ['retry']
        });
        assert.strictEqual(snap.taskId, 'task_1');
        assert.strictEqual(snap.checkpointId, 'chk_1');
        assert.deepStrictEqual(snap.memoryRefs, ['mem_1']);
        assert.deepStrictEqual(snap.remainingWork, ['b']);
        assert.deepStrictEqual(snap.artifactRefs, ['f.js']);
    });
});

test.describe('P3 context assembler', () => {
    let ctx;
    let memories;
    let assembler;
    let projectId;
    test.beforeEach(() => {
        ctx = makeTempDb('p3ctx');
        projectId = withUnitOfWork((repos) => repos.projects.ensure({ projectId: PROJECT, name: 'Ctx' }).projectId, { db: ctx.db });
        memories = new ProjectMemoryService({ db: ctx.db });
        assembler = new ContextAssembler({ db: ctx.db, memories });
    });
    test.afterEach(() => ctx.cleanup());

    test('11. verified memory reaches the prompt with its status label', () => {
        const verified = memories.create({ ownerId: OWNER, projectId, category: 'architecture', title: 'Use SQLite', content: 'Writes go to SQLite WAL.', importance: 5 });
        memories.setStatus(verified.memoryId, OWNER, { status: 'verified', expectedVersion: verified.version });
        memories.create({ ownerId: OWNER, projectId, category: 'fact', title: 'Candidate note', content: 'might be true' });
        const out = assembler.build({ ownerId: OWNER, projectId, goal: 'Implement storage', budgetLimit: 2000 });
        assert.match(out.prompt, /\[verified\/architecture\] Use SQLite/);
        assert.match(out.prompt, /\[candidate\/fact\] Candidate note/);
        assert.deepStrictEqual(out.memoryRefs.length, 2);
        assert.strictEqual(out.snapshot.memoryRefs.length, 2);
    });

    test('12. unrelated memories are not injected and the budget is respected', () => {
        for (let i = 0; i < 30; i++) {
            memories.create({ ownerId: OWNER, projectId, category: 'fact', title: `Unrelated ${i}`, content: 'z'.repeat(200) });
        }
        const out = assembler.build({ ownerId: OWNER, projectId, goal: 'nothing matches', budgetLimit: 400 });
        assert.ok(out.measurement.total <= 400);
        assert.ok(out.memories.length < 30);
    });

    test('13. assembler snapshots persist through the P2 session store', () => {
        const session = new SessionManager({ db: ctx.db });
        const created = session.create({ projectId });
        session.start(created.sessionId);
        memories.create({ ownerId: OWNER, projectId, title: 'Fact', content: 'value' });
        const out = assembler.build({ ownerId: OWNER, projectId, goal: 'goal', budgetLimit: 1000 });
        const snap = assembler.persistSnapshot(session, {
            sessionId: created.sessionId,
            snapshot: out.snapshot,
            taskId: null
        });
        assert.ok(snap.snapshotId);
        const stored = session.listSnapshots(created.sessionId);
        assert.strictEqual(stored.length, 1);
        assert.strictEqual(stored[0].summary.formatVersion, 1);
        assert.ok(stored[0].summary.memoryRefs.length >= 1);
    });
});
