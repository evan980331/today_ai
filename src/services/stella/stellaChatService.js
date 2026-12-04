// P5.9 Stella Chat service.
//
// Deterministic orchestration over the existing services: the chat never writes
// files, never applies a Change Proposal and never selects a Worker itself.
// Every action either calls TaskService / TaskControlService / Proposal Service
// or returns a structured follow-up action that the VS Code client executes
// through the normal HTTP endpoints (where the existing approval gate applies).
const { parseIntent } = require('./intentParser');
const { TaskService } = require('../taskService');
const { TaskControlService } = require('../taskControlService');
const { WorkspaceService } = require('../workspaceService');
const { SqliteTaskStore, SqliteWorkspaceStore } = require('../sqliteStorageAdapters');
const { buildTaskSnapshot, buildWorkerSnapshot } = require('../gateway/gatewayStatus');
const { EntryDispatch } = require('../entry/entryDispatchService');
const { WorkerRegistry } = require('../worker/workerRegistry');
const proposalService = require('../changeProposalService');

const MAX_MESSAGE = 8000;

function chatError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function requireOwner(ownerId) {
    if (typeof ownerId !== 'string' || !ownerId.trim()) throw chatError(401, 'OWNER_REQUIRED', '未授權：請先登入');
    return ownerId.trim();
}

function requireMessage(message) {
    if (typeof message !== 'string' || !message.trim()) {
        throw chatError(400, 'STELLA_MESSAGE_REQUIRED', '請輸入訊息');
    }
    if (message.length > MAX_MESSAGE) {
        throw chatError(400, 'STELLA_MESSAGE_TOO_LONG', `訊息長度上限 ${MAX_MESSAGE} 字元`);
    }
    return message.trim();
}

function text(value, max = 300) {
    const raw = String(value === null || value === undefined ? '' : value);
    return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

function taskLine(task) {
    return `• ${task.title || task.goal || task.taskId}（${task.status}）\n  ${task.taskId}`;
}

class StellaChatService {
    constructor({
        db = null,
        tasks = null,
        workspaces = null,
        control = null,
        dispatch = null,
        workers = null,
        proposals = proposalService,
        snapshotBuilder = buildTaskSnapshot,
        logger = console
    } = {}) {
        this.db = db;
        this.workspaceService = workspaces || new WorkspaceService(new SqliteWorkspaceStore(db));
        this.tasks = tasks || new TaskService(new SqliteTaskStore(db), this.workspaceService);
        this.dispatch = dispatch || EntryDispatch.default({ db });
        this.workers = workers || new WorkerRegistry({ db });
        this.control = control || new TaskControlService({ db, dispatch: this.dispatch });
        this.proposals = proposals;
        this.snapshotBuilder = snapshotBuilder;
        this.logger = logger;
    }

    _uow(fn) {
        const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
        return withUnitOfWork(fn, { db: this.db });
    }

    _conversationStore() {
        return this._uow((repos) => repos.stellaConversations);
    }

    async _conversation(ownerId, conversationId) {
        return this._uow((repos) => repos.stellaConversations.getConversation(conversationId, ownerId));
    }

    async _listConversations(ownerId, limit = 30) {
        return this._uow((repos) => repos.stellaConversations.listConversations(ownerId, { limit }));
    }

    async _messages(conversationId, ownerId, limit = 100) {
        return this._uow((repos) => repos.stellaConversations.listMessages(conversationId, ownerId, { limit }));
    }

    async _lastTaskId(conversationId, ownerId) {
        const messages = await this._messages(conversationId, ownerId, 20);
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            for (const action of messages[i].actions || []) {
                if (action && action.taskId && /^task_[0-9a-f]{24}$/.test(action.taskId)) return action.taskId;
            }
        }
        return null;
    }

    async _defaultWorkspaceId(ownerId, conversation) {
        if (conversation && conversation.workspaceId) return conversation.workspaceId;
        const rows = await this.workspaceService.listByOwner(ownerId);
        const active = rows.find((ws) => ws.status !== 'archived');
        return active ? active.workspaceId : null;
    }

    async _resolveTaskId(ownerId, conversation, intent, fallbackTaskId = null) {
        if (intent.taskId) return intent.taskId;
        if (fallbackTaskId && /^task_[0-9a-f]{24}$/.test(fallbackTaskId)) return fallbackTaskId;
        return this._lastTaskId(conversation.conversationId, ownerId);
    }

    /**
     * Resolve the operator's worker choice *before* a Task exists, so an
     * invalid choice never leaves an undispatched Task behind. Auto keeps the
     * existing Orchestrator selection; a named worker is validated against the
     * real registry (existence, owner, enabled status, task type, capabilities)
     * and is never silently replaced.
     */
    _workerSelection(ownerId, { workerMode = 'auto', workerId = null } = {}) {
        const mode = workerMode === 'manual' || workerId ? 'manual' : 'auto';
        if (mode === 'auto') {
            return { mode: 'auto', workerId: null, workerName: null };
        }
        if (typeof workerId !== 'string' || !workerId.trim()) {
            throw chatError(400, 'STELLA_WORKER_REQUIRED', '已選擇「指定 Worker」，但沒有帶 workerId');
        }
        const worker = this.workers.findForTask(ownerId, { workerId: workerId.trim(), taskType: 'general' });
        return {
            mode: 'manual',
            workerId: worker.workerId,
            workerName: worker.name,
            workerVersion: worker.version,
            runtime: worker.runtime
        };
    }

    /** Create-time Auto dispatch through the existing unified entry. */
    async _autoDispatch({ taskId, ownerId, workerId = null }) {
        try {
            const out = await this.dispatch.dispatchTask({ taskId, ownerId, wait: false, workerId });
            const status = typeof out.status === 'string' ? out.status : null;
            return {
                attempted: true,
                ok: ['scheduled', 'queued', 'running', 'completed'].includes(status),
                status,
                reason: out.reason || null,
                workerId: out.workerId || workerId || null,
                error: null
            };
        } catch (error) {
            return {
                attempted: true,
                ok: false,
                status: 'failed',
                reason: (error && error.code) || 'DISPATCH_FAILED',
                workerId,
                error: text(error && error.message, 300)
            };
        }
    }

    _dispatchSummary(selection, dispatched) {
        const who = selection.mode === 'manual'
            ? `指定 Worker「${selection.workerName}」`
            : 'Auto（由 Stella Orchestrator 選擇 Worker）';
        if (!dispatched || !dispatched.attempted) {
            return { text: `派遣模式：${who}。尚未派遣。`, needsDispatch: true };
        }
        const status = dispatched.status;
        if (['scheduled', 'queued', 'running', 'completed'].includes(status)) {
            const label = {
                scheduled: '已排入派遣佇列',
                queued: '排隊中（等待 Worker／模型資源）',
                running: '已開始執行',
                completed: '已完成'
            }[status];
            return { text: `派遣模式：${who}。${label}。`, needsDispatch: false };
        }
        const reason = dispatched.error || dispatched.reason || 'unknown';
        const explanation = {
            no_worker: '沒有符合條件的已啟用 Worker',
            blocked: 'Worker 政策或模型路由擋下了這次派遣',
            queued: '資源被占用，已排隊',
            runtime_unavailable: '指定的 Worker Runtime 無法使用',
            entry_task_disabled: 'Core 的 Task Entry dispatch 未啟用（TASK_ENTRY_TASK）',
            failed: '派遣失敗'
        }[dispatched.reason] || dispatched.reason || '派遣失敗';
        return {
            text: `派遣模式：${who}。派遣未完成：${explanation}${dispatched.error ? `：${dispatched.error}` : ''}（${reason}）。`,
            needsDispatch: true
        };
    }

    async _reply(intent, ownerId, conversation, context) {
        const { taskId = null, workspaceId = null } = context;
        switch (intent.intent) {
            case 'greeting':
                return {
                    text: '我是 Stella。你可以直接告訴我要做什麼，例如「修正 README 的安裝說明」，或問「有哪些任務？」。',
                    actions: [{ type: 'open_tab', tab: 'chat' }]
                };
            case 'help':
            default:
                return {
                    text: [
                        '我可以直接用自然語言幫你：',
                        '• 建立任務：「建立任務：修正登入錯誤」或直接描述要做的事',
                        '• 查看任務：「列出任務」「task_… 的進度」',
                        '• 控制任務：「暫停 / 繼續 / 取消 task_…」「派遣 task_…」',
                        '• 審核變更：「核准 prop_…」「拒絕 prop_…」（會再請你確認）',
                        '• Workspace：「切換 workspace」「有哪些工作區」',
                        '• 其他：「workers」「記憶」「help」'
                    ].join('\n'),
                    actions: [{ type: 'open_tab', tab: 'tasks' }]
                };
            case 'create_task': {
                const targetWorkspace = workspaceId || await this._defaultWorkspaceId(ownerId, conversation);
                if (!targetWorkspace) {
                    return {
                        text: '目前沒有可用的 Workspace。請先在 VS Code 開啟一個 Repository，Stella 會自動建立隔離 Workspace，或從 Workspace 選單選擇。',
                        actions: [{ type: 'open_tab', tab: 'workspace' }]
                    };
                }
                const goal = intent.goal || intent.title || '';
                let selection;
                try {
                    selection = this._workerSelection(ownerId, context);
                } catch (error) {
                    return {
                        text: `無法使用指定的 Worker：${text(error && error.message, 300)}\n${error && error.code ? `（${error.code}）` : ''}尚未建立任務。`,
                        actions: [{ type: 'open_tab', tab: 'more' }]
                    };
                }
                const task = await this.tasks.createTask({
                    ownerId,
                    // TaskService requires a conversation identifier; keep the
                    // Stella conversation tied to the Task without inventing a
                    // second Task concept.
                    conversationId: `conversation-stella-${conversation.conversationId.replace(/^stella_/, '')}`,
                    workspaceId: targetWorkspace,
                    title: intent.title || goal.slice(0, 80) || 'Stella 任務',
                    goal,
                    metadata: { entry: 'stella_chat', workerSelection: selection }
                });
                // P5.18: Auto mode dispatches immediately through the existing
                // unified entry, so a normal task never waits for a second
                // click. The response reports what actually happened.
                const dispatched = await this._autoDispatch({
                    taskId: task.taskId,
                    ownerId,
                    workerId: selection.workerId
                });
                const summary = this._dispatchSummary(selection, dispatched);
                const title = taskLine(task).split('\n')[0].replace(/^• /, '').replace(/（.*$/, '');
                const lines = [
                    `已建立任務「${title}」。`,
                    task.taskId,
                    summary.text
                ];
                if (dispatched && dispatched.workerId && selection.mode === 'auto') {
                    lines.push(`實際 Worker：${dispatched.workerId}`);
                }
                const actions = [{ type: 'open_task', taskId: task.taskId, label: '查看任務' }];
                if (summary.needsDispatch) actions.unshift({ type: 'dispatch_task', taskId: task.taskId, label: '派遣任務' });
                return { text: lines.join('\n'), actions };
            }
            case 'list_tasks': {
                const rows = await this.tasks.listTasks(ownerId, { limit: 15 });
                if (!rows.length) return { text: '目前沒有任務。直接描述要做的事，我就會建立一個。', actions: [] };
                return {
                    text: `最近的任務（${rows.length}）：\n${rows.map(taskLine).join('\n')}`,
                    actions: rows.slice(0, 6).map((task) => ({ type: 'open_task', taskId: task.taskId, label: text(task.title, 30) }))
                };
            }
            case 'task_status': {
                const id = await this._resolveTaskId(ownerId, conversation, intent, taskId);
                if (!id) return { text: '請提供 task id，例如「task_… 的進度」。', actions: [{ type: 'open_tab', tab: 'tasks' }] };
                const snapshot = this.snapshotBuilder({ db: this.db, taskId: id, ownerId });
                const lines = [
                    `Task ${snapshot.taskId}`,
                    `狀態：${snapshot.status}`,
                    `Worker：${snapshot.workerId || '-'}${snapshot.workerVersion ? ` v${snapshot.workerVersion}` : ''}`,
                    `Run：${snapshot.run ? `${snapshot.run.runId}（${snapshot.run.status}）` : '-'}`,
                    `Session：${snapshot.session ? `${snapshot.session.sessionId}（${snapshot.session.status}）` : '-'}`,
                    `Checkpoint：${snapshot.checkpoint ? `${snapshot.checkpoint.checkpointId}（${snapshot.checkpoint.status}）` : '-'}`,
                    `Artifacts：${(snapshot.artifacts || []).length}`
                ];
                return {
                    text: lines.join('\n'),
                    actions: [
                        { type: 'open_task', taskId: id, label: '查看任務' },
                        { type: 'open_diff', taskId: id, label: '查看 Diff' }
                    ]
                };
            }
            case 'pause_task':
            case 'resume_task':
            case 'cancel_task': {
                const id = await this._resolveTaskId(ownerId, conversation, intent, taskId);
                if (!id) return { text: '請提供要控制的 task id。', actions: [{ type: 'open_tab', tab: 'tasks' }] };
                const verb = intent.intent === 'pause_task' ? '暫停' : intent.intent === 'resume_task' ? '繼續' : '取消';
                try {
                    const out = intent.intent === 'pause_task'
                        ? await this.control.pause({ ownerId, taskId: id })
                        : intent.intent === 'resume_task'
                            ? await this.control.resume({ ownerId, taskId: id })
                            : await this.control.cancel({ ownerId, taskId: id });
                    return {
                        text: `已${verb} ${id}（目前狀態：${out.task.status}）。`,
                        actions: [{ type: 'open_task', taskId: id, label: '查看任務' }]
                    };
                } catch (error) {
                    return { text: `無法${verb} ${id}：${text(error && error.message, 200)}`, actions: [{ type: 'open_task', taskId: id }] };
                }
            }
            case 'dispatch_task': {
                const id = await this._resolveTaskId(ownerId, conversation, intent, taskId);
                if (!id) return { text: '請提供要派遣的 task id。', actions: [{ type: 'open_tab', tab: 'tasks' }] };
                try {
                    const out = await this.dispatch.dispatchTask({ taskId: id, ownerId, wait: false });
                    return {
                        text: `已送出派遣 ${id}（${out.status || out.reason || 'queued'}）。Worker 由 Orchestrator 選擇。`,
                        actions: [{ type: 'open_task', taskId: id, label: '查看進度' }]
                    };
                } catch (error) {
                    return { text: `派遣失敗：${text(error && error.message, 200)}`, actions: [{ type: 'open_task', taskId: id }] };
                }
            }
            case 'approve_proposal':
            case 'reject_proposal': {
                const decision = intent.intent === 'approve_proposal' ? 'approve' : 'reject';
                if (!intent.proposalId) return { text: '請提供 proposal id，例如「核准 prop_…」。', actions: [] };
                try {
                    const proposal = await this.proposals.get({ proposalId: intent.proposalId, owner: ownerId });
                    if (proposal.status !== 'pending') {
                        return { text: `Proposal ${proposal.proposalId} 目前是 ${proposal.status}，不能再審核。`, actions: [] };
                    }
                    return {
                        text: `Proposal ${proposal.proposalId} 有 ${proposal.changes.length} 個檔案變更。\n${decision === 'approve' ? '核准' : '拒絕'}會由你按下確認後才送出，Chat 不會自行套用。`,
                        actions: [{
                            type: 'confirm_proposal',
                            proposalId: proposal.proposalId,
                            decision,
                            label: decision === 'approve' ? '確認核准並套用' : '確認拒絕'
                        }]
                    };
                } catch (error) {
                    return { text: `找不到 Proposal：${text(error && error.message, 200)}`, actions: [] };
                }
            }
            case 'show_diff': {
                const id = await this._resolveTaskId(ownerId, conversation, intent, taskId);
                if (!id) return { text: '請先選擇一個 Task，再查看 Diff。', actions: [{ type: 'open_tab', tab: 'tasks' }] };
                return {
                    text: `已準備 ${id} 的變更審核。`,
                    actions: [{ type: 'open_diff', taskId: id, label: '開啟 Diff' }]
                };
            }
            case 'list_workspaces': {
                const rows = await this.workspaceService.listByOwner(ownerId);
                if (!rows.length) return { text: '目前沒有 Workspace。', actions: [{ type: 'open_tab', tab: 'workspace' }] };
                return {
                    text: rows.map((ws) => `• ${ws.name || ws.workspaceId}（${ws.status}）\n  ${ws.workspaceId}`).join('\n'),
                    actions: rows.slice(0, 6).map((ws) => ({ type: 'select_workspace', workspaceId: ws.workspaceId, label: text(ws.name || ws.workspaceId, 30) }))
                };
            }
            case 'switch_workspace': {
                const rows = await this.workspaceService.listByOwner(ownerId);
                const target = intent.workspaceId
                    ? rows.find((ws) => ws.workspaceId === intent.workspaceId)
                    : rows.find((ws) => ws.status !== 'archived');
                if (!target) return { text: '找不到符合的 Workspace。', actions: [{ type: 'open_tab', tab: 'workspace' }] };
                this._uow((repos) => repos.stellaConversations.updateConversation(
                    conversation.conversationId, ownerId, { workspaceId: target.workspaceId }
                ));
                return {
                    text: `已切換到 Workspace ${target.name || target.workspaceId}。後續建立的任務會使用它。`,
                    actions: [{ type: 'select_workspace', workspaceId: target.workspaceId, label: '查看 Workspace' }]
                };
            }
            case 'list_workers': {
                const snap = buildWorkerSnapshot({ db: this.db, ownerId });
                if (!snap.workers.length) return { text: '目前沒有註冊的 Worker。', actions: [{ type: 'open_tab', tab: 'more' }] };
                return {
                    text: snap.workers.map((w) => `• ${w.name}（${w.status}）${w.runtime || ''} v${w.version || '-'}`).join('\n'),
                    actions: [{ type: 'open_tab', tab: 'more' }]
                };
            }
            case 'open_memory':
                return {
                    text: '專案記憶在 Memory 分頁；你可以用關鍵字搜尋。Stella 不會把密碼或 Token 寫入記憶。',
                    actions: [{ type: 'open_tab', tab: 'more' }]
                };
        }
    }

    async chat({
        ownerId, message, conversationId = null, taskId = null, workspaceId = null,
        workerMode = 'auto', workerId = null
    } = {}) {
        const who = requireOwner(ownerId);
        const clean = requireMessage(message);
        let conversation;
        if (conversationId) {
            conversation = await this._conversation(who, conversationId);
            if (!conversation) throw chatError(404, 'STELLA_CONVERSATION_NOT_FOUND', '找不到此對話');
            if (workspaceId) {
                await this.workspaceService.getById(workspaceId, who);
                conversation = this._uow((repos) => repos.stellaConversations.updateConversation(
                    conversation.conversationId, who, { workspaceId }
                ));
            }
        } else {
            let validWorkspace = null;
            if (workspaceId) {
                await this.workspaceService.getById(workspaceId, who);
                validWorkspace = workspaceId;
            }
            conversation = this._uow((repos) => repos.stellaConversations.createConversation({
                ownerId: who,
                workspaceId: validWorkspace,
                title: clean.split(/\r?\n/)[0].slice(0, 60) || 'Stella'
            }));
        }

        const intent = parseIntent(clean);
        const intentName = intent.intent;
        const userMessage = this._uow((repos) => repos.stellaConversations.appendMessage({
            conversationId: conversation.conversationId,
            ownerId: who,
            role: 'user',
            content: clean
        }));

        let reply;
        try {
            reply = await this._reply(intent, who, conversation, { taskId, workspaceId, workerMode, workerId });
        } catch (error) {
            if (this.logger && this.logger.warn) this.logger.warn('[StellaChat] intent failed:', error && error.message);
            reply = { text: `我無法完成這個操作：${text(error && error.message, 300)}`, actions: [] };
        }

        const assistantMessage = this._uow((repos) => repos.stellaConversations.appendMessage({
            conversationId: conversation.conversationId,
            ownerId: who,
            role: 'assistant',
            content: reply.text,
            intent: intentName,
            actions: reply.actions || []
        }));

        return {
            conversation: await this._conversation(who, conversation.conversationId),
            userMessage,
            message: assistantMessage,
            reply: { text: reply.text, actions: reply.actions || [], intent: intentName }
        };
    }

    async listConversations(ownerId, limit = 30) {
        return this._listConversations(requireOwner(ownerId), limit);
    }

    async history({ ownerId, conversationId, limit = 100 }) {
        const who = requireOwner(ownerId);
        const conversation = await this._conversation(who, conversationId);
        if (!conversation) throw chatError(404, 'STELLA_CONVERSATION_NOT_FOUND', '找不到此對話');
        return { conversation, messages: await this._messages(conversationId, who, limit) };
    }
}

module.exports = { StellaChatService, chatError, MAX_MESSAGE };
