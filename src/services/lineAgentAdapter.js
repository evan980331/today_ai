// LINE Bridge — Core⇌LINE 介面適配器
//
// 封裝 LINE 訊息與 Today AI 正式核心服務（agentOrchestrator）的邊界。
// LINE Bridge 僅作為傳輸/佇列層，真正的 Agent 執行必須呼叫 agentOrchestrator，
// 不得複製或另寫一套 Agent 執行引擎。
//
// 介面契約：
//   execute({ messageId, content, timeoutMs }) ->
//     { executionStatus, resultText?, errorSummary?, errorType?, taskId? }
//
//   executionStatus ∈ 'pending'|'processing'|'completed'|'failed'
//   errorType ∈ 'task_creation_failed'|'agent_failed'|'agent_timeout'|'agent_aborted'
//
// 由 lineConnector 呼叫；可獨立單元測試（以 mock orchestrator）。

const agentOrchestrator = require('./agentOrchestrator');
const lineClient = require('./lineClient');

function mask(e) {
    return lineClient.maskError(e);
}

function classifyError(e) {
    const code = e && e.code;
    if (code === 'TIMEOUT') return { errorType: 'agent_timeout', summary: 'Agent 執行逾時' };
    if (code === 'ABORTED') return { errorType: 'agent_aborted', summary: 'Agent 執行中止' };
    return { errorType: 'agent_failed', summary: `Agent 執行失敗：${mask(e)}` };
}

class LineAgentAdapter {
    constructor({ orchestrator = null, sessionId = null, owner = null, runtime = null, tools = null } = {}) {
        this.orchestrator = orchestrator || agentOrchestrator;
        this.sessionId = sessionId || process.env.LINE_BRIDGE_SESSION_ID || 'line-bridge';
        this.owner = owner || process.env.LINE_BRIDGE_OWNER || 'line-bridge';
        this.runtime = runtime || process.env.LINE_BRIDGE_RUNTIME || 'opencode';
        this.tools = tools || null;
    }

    // 建立並執行一個 LINE 訊息對應的 Agent 任務。
    // 回傳 { executionStatus, resultText?, errorSummary?, errorType?, taskId? }。
    // 絕不拋出未捕捉的錯誤：所有失敗皆轉為結構化回傳，讓呼叫者決定送達狀態。
    //
    // 可選擇性傳入 `signal`：由呼叫者（Connector）持有 AbortController，用於
    // 租約續期迴圈與優雅停止。若未傳入，適配器自行建立短命的 AbortController。
    async execute({ messageId, content, timeoutMs, signal } = {}) {
        if (!content || typeof content !== 'string' || !content.trim()) {
            return {
                executionStatus: 'failed',
                errorSummary: '訊息內容為空，無法執行',
                errorType: 'task_creation_failed',
                taskId: null,
            };
        }

        let task;
        try {
            task = this.orchestrator.createTask({
                prompt: content.trim(),
                sessionId: this.sessionId,
                owner: this.owner,
                runtime: this.runtime,
                tools: this.tools || [],
            });
        } catch (e) {
            return {
                executionStatus: 'failed',
                errorSummary: `建立任務失敗：${mask(e)}`,
                errorType: 'task_creation_failed',
                taskId: null,
            };
        }

        const localController = signal ? null : new AbortController();
        const effectiveSignal = signal || localController.signal;
        try {
            const out = await this.orchestrator.runTask(task.id, {
                signal: effectiveSignal,
                timeoutMs,
            });
            const resultText = (out && out.result) ? String(out.result) : '(空結果)';
            return {
                executionStatus: 'completed',
                resultText,
                taskId: task.id,
            };
        } catch (e) {
            const { errorType, summary } = classifyError(e);
            return {
                executionStatus: 'failed',
                errorSummary: summary,
                errorType,
                taskId: task.id,
            };
        } finally {
            if (localController) {
                try { localController.abort(); } catch {}
            }
        }
    }

    // 僅查詢任務狀態，不執行。
    getTask(taskId) {
        if (!this.orchestrator || typeof this.orchestrator.getTask !== 'function') return null;
        return this.orchestrator.getTask(taskId);
    }

    // 中止執行中的任務。
    abortTask(taskId) {
        if (!this.orchestrator || typeof this.orchestrator.abortTask !== 'function') {
            return { ok: false, reason: 'orchestrator 不支援 abort' };
        }
        return this.orchestrator.abortTask(taskId);
    }
}

module.exports = { LineAgentAdapter, classifyError, mask };
