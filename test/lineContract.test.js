// LINE Bridge — Core⇌LINE 介面契約測試
//
// 以 mock agentOrchestrator 獨立驗證 lineAgentAdapter 契約，不需真實 LINE
// 憑證、不需資料庫、不啟動伺服器。驗證：
//   1. 建立任務 → 執行 → 結果回傳（適配器呼叫正式 orchestrator，非另寫 Agent 引擎）
//   2. 錯誤分類：逾時/中止/一般失敗/建立任務失敗
//   3. 空訊息內容處理
//   4. 訊號中止傳遞（signal）
//   5. 適配器可交換（可注入 mock orchestrator）

require('dotenv').config();
process.env.MOCK_OPENCODE = 'true';
process.env.NODE_ENV = 'development';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { LineAgentAdapter, classifyError } = require('../src/services/lineAgentAdapter');

function makeMockOrchestrator(options = {}) {
    const {
        createTaskResult = { id: 'task_abc123', status: 'queued' },
        runTaskResult = { result: 'mock agent result', mcpTools: [] },
        runTaskError = null,
        respectSignal = false,
        getTaskResult = null,
    } = options;

    const createTaskCalls = [];
    const runTaskCalls = [];
    const abortCalls = [];

    const orchestrator = {
        createTaskResult,
        runTaskResult,
        runTaskError,
        createTask: (input) => {
            createTaskCalls.push(input);
            return { ...createTaskResult };
        },
        runTask: async (id, opts) => {
            runTaskCalls.push({ id, opts });
            if (respectSignal && opts.signal && opts.signal.aborted) {
                const e = new Error('aborted');
                e.code = 'ABORTED';
                throw e;
            }
            if (orchestrator.runTaskError) throw orchestrator.runTaskError;
            return { ...orchestrator.runTaskResult };
        },
        abortTask: (id) => {
            abortCalls.push(id);
            return { ok: true };
        },
        getTask: (id) => getTaskResult,
        createTaskCalls,
        runTaskCalls,
        abortCalls,
        _setRunTaskResult: (r) => {
            orchestrator.runTaskResult = r;
        },
    };
    return orchestrator;
}

describe('Core⇌LINE 介面契約：LineAgentAdapter', () => {
    let orchestrator;
    let adapter;

    beforeEach(() => {
        orchestrator = makeMockOrchestrator();
        adapter = new LineAgentAdapter({
            orchestrator,
            sessionId: 'line-bridge-test',
            owner: 'line-bridge-test',
            runtime: 'opencode',
            tools: [],
        });
    });

    afterEach(() => {
        adapter = null;
        orchestrator = null;
    });

    it('建立任務 → 執行 → 結果回傳；適配器呼叫正式 orchestrator（非另寫 Agent 引擎）', async () => {
        const out = await adapter.execute({
            messageId: 'lm-1',
            content: 'LINE 使用者輸入',
            timeoutMs: 60000,
        });

        assert.equal(out.executionStatus, 'completed');
        assert.equal(out.resultText, 'mock agent result');
        assert.equal(out.taskId, 'task_abc123');

        // 驗證適配器確實呼叫 orchestrator.createTask / runTask
        assert.equal(orchestrator.createTaskCalls.length, 1);
        assert.equal(orchestrator.createTaskCalls[0].prompt, 'LINE 使用者輸入');
        assert.equal(orchestrator.createTaskCalls[0].sessionId, 'line-bridge-test');
        assert.equal(orchestrator.createTaskCalls[0].owner, 'line-bridge-test');
        assert.equal(orchestrator.createTaskCalls[0].runtime, 'opencode');
        assert.deepEqual(orchestrator.createTaskCalls[0].tools, []);

        assert.equal(orchestrator.runTaskCalls.length, 1);
        assert.equal(orchestrator.runTaskCalls[0].id, 'task_abc123');
        assert.equal(orchestrator.runTaskCalls[0].opts.timeoutMs, 60000);
        // 無外部 signal 時，適配器自行建立 AbortController，runTask 應收到一個 AbortSignal
        assert.ok(orchestrator.runTaskCalls[0].opts.signal);
        assert.equal(typeof orchestrator.runTaskCalls[0].opts.signal.aborted, 'boolean');
    });

    it('Agent 執行成功但結果為空字串時，回傳 (空結果)', async () => {
        orchestrator._setRunTaskResult({ result: '' });
        const out = await adapter.execute({ messageId: 'lm-2', content: 'x', timeoutMs: 1000 });
        assert.equal(out.executionStatus, 'completed');
        assert.equal(out.resultText, '(空結果)');
    });

    it('Agent 執行失敗：execution_status=failed，錯誤分類為 agent_failed，不誤認為送達失敗', async () => {
        const err = new Error('planner rejected');
        err.code = 'PLANNING_ERROR';
        orchestrator.runTaskError = err;

        const out = await adapter.execute({ messageId: 'lm-3', content: 'x', timeoutMs: 1000 });
        assert.equal(out.executionStatus, 'failed');
        assert.equal(out.errorType, 'agent_failed');
        assert.ok(out.errorSummary.includes('Agent 執行失敗'));
        assert.equal(out.taskId, 'task_abc123');
    });

    it('Agent 逾時：errorType=agent_timeout，與一般失敗區分', async () => {
        const err = new Error('timeout');
        err.code = 'TIMEOUT';
        orchestrator.runTaskError = err;

        const out = await adapter.execute({ messageId: 'lm-4', content: 'x', timeoutMs: 1000 });
        assert.equal(out.executionStatus, 'failed');
        assert.equal(out.errorType, 'agent_timeout');
        assert.ok(out.errorSummary.includes('逾時'));
    });

    it('Agent 中止：errorType=agent_aborted', async () => {
        const err = new Error('aborted');
        err.code = 'ABORTED';
        orchestrator.runTaskError = err;

        const out = await adapter.execute({ messageId: 'lm-5', content: 'x', timeoutMs: 1000 });
        assert.equal(out.executionStatus, 'failed');
        assert.equal(out.errorType, 'agent_aborted');
        assert.ok(out.errorSummary.includes('中止'));
    });

    it('建立任務失敗：errorType=task_creation_failed，taskId 為 null', async () => {
        orchestrator.createTask = () => {
            const e = new Error('workspace not found');
            e.status = 404;
            throw e;
        };

        const out = await adapter.execute({ messageId: 'lm-6', content: 'x', timeoutMs: 1000 });
        assert.equal(out.executionStatus, 'failed');
        assert.equal(out.errorType, 'task_creation_failed');
        assert.equal(out.taskId, null);
        assert.ok(out.errorSummary.includes('建立任務失敗'));
    });

    it('空訊息內容：不建立任務，回傳失敗', async () => {
        const out = await adapter.execute({ messageId: 'lm-7', content: '', timeoutMs: 1000 });
        assert.equal(out.executionStatus, 'failed');
        assert.equal(out.errorType, 'task_creation_failed');
        assert.equal(orchestrator.createTaskCalls.length, 0);
        assert.equal(orchestrator.runTaskCalls.length, 0);
    });

    it('空白訊息內容：不建立任務，回傳失敗', async () => {
        const out = await adapter.execute({ messageId: 'lm-8', content: '   ', timeoutMs: 1000 });
        assert.equal(out.executionStatus, 'failed');
        assert.equal(orchestrator.createTaskCalls.length, 0);
    });

    it('訊號中止傳遞給 orchestrator.runTask；中止時回傳 agent_aborted', async () => {
        const respectingOrchestrator = makeMockOrchestrator({ respectSignal: true });
        const signalAdapter = new LineAgentAdapter({
            orchestrator: respectingOrchestrator,
            sessionId: 's',
            owner: 'o',
        });
        const externalController = new AbortController();
        externalController.abort();

        const out = await signalAdapter.execute({
            messageId: 'lm-9',
            content: 'x',
            timeoutMs: 1000,
            signal: externalController.signal,
        });
        // signal 被傳遞給 runTask
        assert.equal(respectingOrchestrator.runTaskCalls[0].opts.signal, externalController.signal);
        // 已中止的 signal 導致 agent_aborted
        assert.equal(out.executionStatus, 'failed');
        assert.equal(out.errorType, 'agent_aborted');
        assert.ok(out.errorSummary.includes('中止'));
    });

    it('訊號未中止時，runTask 收到正常 signal 並執行成功', async () => {
        const respectingOrchestrator = makeMockOrchestrator({ respectSignal: true });
        const signalAdapter = new LineAgentAdapter({
            orchestrator: respectingOrchestrator,
            sessionId: 's',
            owner: 'o',
        });
        const externalController = new AbortController();

        const out = await signalAdapter.execute({
            messageId: 'lm-9b',
            content: 'x',
            timeoutMs: 1000,
            signal: externalController.signal,
        });
        assert.equal(out.executionStatus, 'completed');
        assert.equal(respectingOrchestrator.runTaskCalls[0].opts.signal, externalController.signal);
        assert.equal(out.resultText, 'mock agent result');
    });

    it('getTask / abortTask 委派給 orchestrator', () => {
        assert.equal(adapter.getTask('task_abc123'), null);
        const abortRes = adapter.abortTask('task_abc123');
        assert.equal(abortRes.ok, true);
        assert.deepEqual(orchestrator.abortCalls, ['task_abc123']);
    });

    it('訊息 ID 傳遞但不影響執行結果（追蹤 ID 用於關聯 webhook 與任務）', async () => {
        const out = await adapter.execute({
            messageId: 'lm-track-001',
            content: '追蹤測試',
            timeoutMs: 5000,
        });
        assert.equal(out.executionStatus, 'completed');
        assert.equal(out.taskId, 'task_abc123');
    });
});

describe('classifyError 工具函數', () => {
    it('逢 TIMEOUT 回傳 agent_timeout', () => {
        const { errorType, summary } = classifyError(new Error('t', { cause: { code: 'TIMEOUT' } }));
        // classifyError 讀 e.code，這裡直接設 code
        const e = new Error('timeout');
        e.code = 'TIMEOUT';
        const r = classifyError(e);
        assert.equal(r.errorType, 'agent_timeout');
        assert.ok(r.summary.includes('逾時'));
    });

    it('逢 ABORTED 回傳 agent_aborted', () => {
        const e = new Error('aborted');
        e.code = 'ABORTED';
        const r = classifyError(e);
        assert.equal(r.errorType, 'agent_aborted');
        assert.ok(r.summary.includes('中止'));
    });

    it('其他錯誤回傳 agent_failed', () => {
        const e = new Error('boom');
        const r = classifyError(e);
        assert.equal(r.errorType, 'agent_failed');
        assert.ok(r.summary.includes('Agent 執行失敗'));
    });
});
