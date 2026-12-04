// P5 Gateway Core — platform-neutral command handling over existing services.
//
// Discord/LINE adapters only translate transport payloads. This service owns
// authorization, idempotency, Task creation through EntryDispatch and the
// control commands; it never executes a Worker, writes a model result, or
// invents Task state. All state reads come from existing tables/events.
const crypto = require('crypto');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { sessionKey: gatewaySessionKeyOf } = require('../../db/gatewayRuntimeRepositories');
const { conflictError } = require('../domainErrors');
const { EntryDispatch } = require('../entry/entryDispatchService');
const proposalService = require('../changeProposalService');
const {
    buildTaskSnapshot, buildWorkerSnapshot, buildQueueSnapshot,
    renderTaskStatus, renderWorkers, renderQueue, truncate
} = require('./gatewayStatus');
const { StatusPublisher } = require('./statusPublisher');
const { ArtifactPresentationService } = require('./artifactService');

const MAX_PROMPT = 8000;

function gatewayError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function normalizeOptions(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) return {};
    return options;
}

function parseCommand({ command = null, content = '' } = {}) {
    const text = typeof content === 'string' ? content.trim() : '';
    let tokens;
    if (command && typeof command === 'string') {
        tokens = command.trim().replace(/^\//, '').split(/\s+/).filter(Boolean);
    } else if (text.startsWith('/')) {
        tokens = text.slice(1).trim().split(/\s+/).filter(Boolean);
    } else {
        // A plain Discord message is a conversation, not an implicit high-impact Task.
        return text ? { action: 'chat', prompt: text } : { action: 'help' };
    }
    if (!tokens.length) return { action: 'help' };
    const head = tokens.shift().toLowerCase();
    if (head === 'task' || head === 'tasks') {
        const sub = (tokens.shift() || 'list').toLowerCase();
        if (sub === 'create' || sub === 'new') return { action: 'create', prompt: tokens.join(' ') };
        if (sub === 'chat') return { action: 'chat', prompt: tokens.join(' ') };
        if (sub === 'list') return { action: 'list' };
        if (sub === 'artifacts') return { action: 'artifacts', taskId: tokens[0] || null };
        if (sub === 'show') return { action: 'show', taskId: tokens[0] || null };
        if (['status', 'pause', 'resume', 'cancel', 'redispatch', 'logs'].includes(sub)) {
            return { action: sub, taskId: tokens[0] || null };
        }
        return { action: 'help' };
    }
    if (head === 'chat') return { action: 'chat', prompt: tokens.join(' ') };
    if (head === 'project') return { action: 'project', sub: (tokens.shift() || 'current').toLowerCase(), projectId: tokens[0] || null };
    if (head === 'workspace') {
        const sub = (tokens.shift() || 'current').toLowerCase();
        if (sub === 'repo') {
            const repoSub = (tokens.shift() || 'status').toLowerCase();
            return { action: 'workspaceRepo', repoSub, repoArg: tokens[0] || null };
        }
        return { action: 'workspace', sub, workspaceId: tokens[0] || null };
    }
    if (head === 'proposal') {
        const first = tokens.shift();
        if (first === 'view') return { action: 'proposal', proposalId: tokens[0] || null };
        if (first === 'approve' || first === 'reject') return { action: first, proposalId: tokens[0] || null };
        return { action: 'proposal', proposalId: first || null };
    }
    if (head === 'worker' || head === 'workers') {
        const sub = (tokens.shift() || 'list').toLowerCase();
        if (sub === 'status') return { action: 'workerStatus', workerId: tokens[0] || null };
        return { action: 'workers' };
    }
    if (head === 'queue') return { action: 'queue' };
    if (head === 'approve' || head === 'reject') return { action: head, proposalId: tokens[0] || null, reason: tokens.slice(1).join(' ') || null };
    if (head === 'status') {
        // `/status` without an id is a Gateway overview, not a Task lookup.
        return tokens[0] ? { action: 'status', taskId: tokens[0] } : { action: 'overview' };
    }
    if (head === 'show') return { action: 'show', taskId: tokens[0] || null };
    if (['pause', 'resume', 'cancel', 'redispatch', 'logs', 'artifacts'].includes(head)) {
        return { action: head, taskId: tokens[0] || null };
    }
    if (head === 'help') return { action: 'help' };
    // Unknown slash command: treat the remainder as a normal prompt rather than
    // inventing a new capability.
    return { action: 'create', prompt: text };
}

class GatewayCore {
    constructor({
        db = null,
        entry = null,
        proposals = null,
        transport = null,
        publisher = null,
        artifacts = null,
        now = () => Date.now(),
        watchIntervalMs = 2000,
        maxWatchMs = 300000,
        logger = console
    } = {}) {
        this.db = db;
        this.entry = entry || null;
        this.proposals = proposals || proposalService;
        this.transport = transport;
        this.now = now;
        this.logger = logger;
        this.publisher = publisher || (transport ? new StatusPublisher({ transport, now, logger }) : null);
        this.artifacts = artifacts || new ArtifactPresentationService({ db, env: process.env });
        this.watchIntervalMs = Number.isInteger(watchIntervalMs) && watchIntervalMs > 0 ? watchIntervalMs : 2000;
        this.maxWatchMs = Number.isInteger(maxWatchMs) && maxWatchMs > 0 ? maxWatchMs : 300000;
        this.watchers = new Set();
    }

    /**
     * Event-driven-ish status refresh for long Tasks: poll the durable snapshot
     * and edit the mapped message until the Task is terminal. Timers are
     * unref'd and a publish failure never affects the Task.
     */
    _watchTask(binding, taskId) {
        if (!this.publisher || this.watchers.has(taskId)) return;
        this.watchers.add(taskId);
        const started = this.now();
        const tick = async () => {
            try {
                const snapshot = buildTaskSnapshot({ db: this.db, taskId, ownerId: binding.ownerId });
                const terminal = ['completed', 'failed', 'cancelled'].includes(snapshot.status);
                if (terminal) this._syncArtifacts(binding, taskId);
                await this._publish(binding, taskId, { force: terminal });
                if (terminal || this.now() - started > this.maxWatchMs) {
                    this.watchers.delete(taskId);
                    return;
                }
                const timer = setTimeout(tick, this.watchIntervalMs);
                if (timer.unref) timer.unref();
            } catch {
                this.watchers.delete(taskId);
            }
        };
        const timer = setTimeout(tick, this.watchIntervalMs);
        if (timer.unref) timer.unref();
    }

    static default(options = {}) {
        return new GatewayCore(options);
    }

    _entry() {
        if (!this.entry) this.entry = EntryDispatch.default();
        return this.entry;
    }

    _uow(fn) {
        return withUnitOfWork(fn, { db: this.db });
    }

    _authorize({ platform = 'discord', guildId = '', channelId, userId }) {
        if (!channelId || !userId) throw gatewayError(403, 'GATEWAY_UNAUTHORIZED', '缺少 channel 或 user 身分');
        const binding = this._uow((repos) => repos.gatewayBindings.resolve({ platform, guildId, channelId, userId }));
        if (!binding) throw gatewayError(403, 'GATEWAY_UNAUTHORIZED', '此頻道或使用者未被授權');
        return binding;
    }

    /**
     * Read-only authorization probe for the interaction ACK path. It performs
     * the same binding lookup as handleEvent but never claims an event.
     */
    authorize(scope = {}) {
        return this._authorize(scope);
    }

    _scope({ platform = 'discord', guildId = '', channelId, userId }) {
        return { platform, guildId: String(guildId || ''), channelId: String(channelId || ''), userId: String(userId || '') };
    }

    /** Current project/workspace/session for this platform identity. */
    _context(binding, scope) {
        const stored = this._uow((repos) => repos.gatewaySessions.get(scope));
        if (!stored || stored.ownerId !== binding.ownerId) {
            return { projectId: binding.projectId, workspaceId: binding.workspaceId, sessionId: null };
        }
        const allowed = this._uow((repos) => repos.gatewayBindings.listForUser(scope)
            .filter((b) => b.ownerId === binding.ownerId)
            .some((b) => b.projectId === stored.projectId));
        if (!allowed) return { projectId: binding.projectId, workspaceId: binding.workspaceId, sessionId: null };
        const workspace = this._uow((repos) => repos.workspaces.getById(stored.workspaceId));
        if (!workspace || workspace.projectId !== stored.projectId ||
            (workspace.ownerId && workspace.ownerId !== binding.ownerId)) {
            return { projectId: binding.projectId, workspaceId: binding.workspaceId, sessionId: null };
        }
        return { projectId: stored.projectId, workspaceId: stored.workspaceId, sessionId: stored.sessionId };
    }

    _audit(binding, action, targetId, outcome, detail = {}) {
        try {
            this._uow((repos) => repos.gatewayAudit.append({
                platform: 'discord', actorId: binding.userId || binding.ownerId,
                action, targetId, outcome, detail
            }));
        } catch { /* audit must not mask the operation result */ }
    }

    _requireOwner(binding, operation) {
        if (binding.role !== 'owner') {
            throw gatewayError(403, 'GATEWAY_FORBIDDEN', `${operation} 需要 owner 權限`);
        }
    }

    _task(binding, taskId) {
        if (!taskId || typeof taskId !== 'string') throw gatewayError(400, 'GATEWAY_TASK_REQUIRED', '需要 task id');
        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, binding.ownerId));
        if (!task) throw gatewayError(404, 'GATEWAY_TASK_NOT_FOUND', '找不到此 Task');
        return task;
    }

    _eventKey({ platform, interactionId = null, channelId, messageId = null }) {
        if (interactionId) return `${platform}:interaction:${interactionId}`;
        if (messageId) return `${platform}:message:${channelId}:${messageId}`;
        return `${platform}:event:${crypto.randomBytes(12).toString('hex')}`;
    }

    async _publish(binding, taskId, { force = false } = {}) {
        if (!this.publisher) return null;
        let mapping = this._uow((repos) => repos.gatewayMessages.getByTask(taskId));
        if (!mapping) return null;
        const snapshot = buildTaskSnapshot({ db: this.db, taskId, ownerId: binding.ownerId });
        const content = renderTaskStatus(snapshot);
        const result = await this.publisher.publish({
            channelId: mapping.channelId,
            taskId,
            content,
            mapping,
            force
        });
        this._recordDelivery({
            deliveryKey: `${mapping.eventKey || `task:${taskId}`}:status`,
            gatewaySessionKey: mapping.gatewaySessionKey,
            eventKey: mapping.eventKey,
            taskId,
            platform: mapping.platform,
            guildId: mapping.guildId,
            channelId: mapping.channelId,
            messageKind: 'status',
            discordMessageId: (result && (result.messageId || mapping.statusMessageId)) || null,
            status: result && result.error ? 'failed' : (result && result.skipped ? 'skipped' : 'sent'),
            failureReason: result && result.error ? result.error : null
        });
        if (result && result.messageId && !mapping.statusMessageId) {
            this._uow((repos) => repos.gatewayMessages.setStatusMessage(taskId, result.messageId));
        }
        return result;
    }

    /**
     * Entry point for both platforms. Never throws for authorization or command
     * errors: returns `{ok:false, code, status, content}` so the adapter can
     * answer the platform without leaking internals.
     */
    async handleEvent({
        platform = 'discord', guildId = '', channelId, userId,
        messageId = null, interactionId = null, content = '', command = null,
        options = {}, dispatchWait = false
    } = {}) {
        let binding;
        try {
            binding = this._authorize({ platform, guildId, channelId, userId });
        } catch (error) {
            return this._failure(error);
        }

        const parsed = parseCommand({ command, content });
        const scope = this._scope({ platform, guildId, channelId, userId });
        const context = this._context(binding, scope);
        const gatewaySessionKey = gatewaySessionKeyOf(scope);
        const eventKey = this._eventKey({ platform, interactionId, channelId, messageId });
        const claimed = this._uow((repos) => repos.gatewayInteractions.claim({
            eventKey, platform, guildId, channelId, userId,
            command: parsed.action === 'create' ? 'create' : parsed.action,
            gatewaySessionKey
        }));
        if (!claimed.created) {
            this._uow((repos) => repos.gatewayInteractions.markDuplicate(eventKey, claimed.record));
            return {
                ok: true,
                duplicate: true,
                taskId: claimed.record ? claimed.record.taskId : null,
                eventKey,
                gatewaySessionKey,
                content: '此事件已處理（idempotent），未重複執行。',
                response: claimed.record ? claimed.record.response : null
            };
        }

        try {
            const result = await this._execute(parsed, {
                binding, context, platform, guildId, channelId, userId,
                messageId, interactionId, content, options: normalizeOptions(options), dispatchWait,
                eventKey, gatewaySessionKey
            });
            this._uow((repos) => repos.gatewayInteractions.complete(eventKey, {
                taskId: result.taskId || null,
                status: 'completed',
                response: { action: parsed.action, content: result.content }
            }));
            return { ok: true, eventKey, gatewaySessionKey, ...result };
        } catch (error) {
            this._uow((repos) => repos.gatewayInteractions.complete(eventKey, {
                taskId: (error && error.taskId) || null,
                status: 'failed',
                response: { action: parsed.action, error: error.message, code: error.code || null }
            }));
            return this._failure(error);
        }
    }

    async _execute(parsed, ctx) {
        const { binding } = ctx;
        switch (parsed.action) {
            case 'chat': return this._chat(parsed, ctx);
            case 'create': return this._createTask(parsed, ctx);
            case 'project': return this._project(parsed, ctx);
            case 'workspace': return this._workspace(parsed, ctx);
            case 'workspaceRepo': return this._workspaceRepo(parsed, ctx);
            case 'proposal': return this._proposal(parsed, ctx);
            case 'artifacts': return this._artifacts(parsed, ctx);
            case 'list': return this._list(binding);
            case 'overview': return this._overview(binding);
            case 'show': return this._show(binding, parsed.taskId || ctx.options.taskId);
            case 'status': return this._status(binding, parsed.taskId || ctx.options.taskId);
            case 'logs': return this._logs(binding, parsed.taskId || ctx.options.taskId);
            case 'pause': return this._pause(binding, parsed.taskId || ctx.options.taskId);
            case 'resume': return this._resume(binding, parsed.taskId || ctx.options.taskId);
            case 'cancel': return this._cancel(binding, parsed.taskId || ctx.options.taskId);
            case 'redispatch': return this._redispatch(binding, parsed.taskId || ctx.options.taskId);
            case 'workers': return this._workers(binding);
            case 'workerStatus': return this._workerStatus(binding, parsed.workerId || ctx.options.workerId);
            case 'queue': return this._queue(binding);
            case 'approve': return this._approve(binding, parsed.proposalId || ctx.options.proposalId, ctx);
            case 'reject': return this._reject(binding, parsed.proposalId || ctx.options.proposalId, ctx);
            default: return this._help();
        }
    }

    async _chat(parsed, ctx) {
        const { binding, context } = ctx;
        this._requireOwner(binding, '使用 Chat');
        const prompt = String(parsed.prompt || ctx.options.prompt || '').trim();
        if (!prompt) throw gatewayError(400, 'GATEWAY_PROMPT_REQUIRED', '需要對話內容');
        if (prompt.length > MAX_PROMPT) throw gatewayError(400, 'GATEWAY_PROMPT_TOO_LONG', `內容最長 ${MAX_PROMPT} 字`);
        const workspace = this._uow((repos) => repos.workspaces.getById(context.workspaceId));
        if (!workspace || (workspace.ownerId && workspace.ownerId !== binding.ownerId)) {
            throw gatewayError(409, 'GATEWAY_WORKSPACE_MISSING', '綁定的 workspace 不存在或不屬於此 owner');
        }
        if (workspace.projectId !== context.projectId) {
            throw gatewayError(409, 'GATEWAY_WORKSPACE_MISMATCH', '綁定的 workspace 不屬於目前的 Project');
        }
        // Keep the session mapping atomic with a successful Chat dispatch. If
        // the entry is disabled or dispatch fails, do not leave a session row
        // that can never refer to a completed Chat.
        const sessionId = context.sessionId || `chat_${crypto.randomBytes(12).toString('hex')}`;
        let out;
        try {
            out = await this._entry().dispatchChat({
                ownerId: binding.ownerId,
                prompt,
                workspaceId: context.workspaceId,
                projectId: context.projectId,
                sessionId,
                gatewaySessionKey: ctx.gatewaySessionKey,
                gatewayEventKey: ctx.eventKey
            });
        } catch (error) {
            const wrapped = gatewayError(error.status || 500, error.code || 'GATEWAY_CHAT_FAILED', error.message);
            if (error && error.taskId) wrapped.taskId = error.taskId;
            throw wrapped;
        }
        if (!out || out.path !== 'engine') {
            const reason = out && (out.reason || out.error) ? (out.reason || out.error) : 'chat_runtime_unavailable';
            const failed = gatewayError(503, 'GATEWAY_CHAT_UNAVAILABLE', `Chat 入口目前不可用（${reason}）`);
            // A failed dispatch may already have created a Task before the
            // entry fell back. Keep that Task traceable from this message; the
            // interaction row will also point at it instead of hiding it.
            if (out && out.taskId) {
                failed.taskId = out.taskId;
                this._recordSourceMessage(ctx, out.taskId);
            }
            throw failed;
        }
        const session = this._uow((repos) => repos.gatewaySessions.upsert({
            platform: ctx.platform, guildId: ctx.guildId, channelId: ctx.channelId, userId: ctx.userId,
            ownerId: binding.ownerId, projectId: context.projectId, workspaceId: context.workspaceId,
            sessionId
        }));
        this._recordSourceMessage(ctx, out.taskId, session.sessionKey);
        return {
            chat: true,
            taskId: out.taskId || null,
            sessionId: session.sessionId,
            gatewaySessionKey: session.sessionKey,
            eventKey: ctx.eventKey,
            mode: out.mode || null,
            content: out.result || '（Chat 沒有回覆內容）'
        };
    }

    async _createTask(parsed, ctx) {
        const { binding, context } = ctx;
        this._requireOwner(binding, '建立 Task');
        const prompt = String(parsed.prompt || ctx.options.prompt || '').trim();
        if (!prompt) throw gatewayError(400, 'GATEWAY_PROMPT_REQUIRED', '需要任務內容');
        if (prompt.length > MAX_PROMPT) throw gatewayError(400, 'GATEWAY_PROMPT_TOO_LONG', `內容最長 ${MAX_PROMPT} 字`);

        const workspace = this._uow((repos) => repos.workspaces.getById(context.workspaceId));
        if (!workspace || (workspace.ownerId && workspace.ownerId !== binding.ownerId)) {
            throw gatewayError(409, 'GATEWAY_WORKSPACE_MISSING', '綁定的 workspace 不存在或不屬於此 owner');
        }
        const projectId = context.projectId;
        const taskId = `task_${crypto.randomBytes(12).toString('hex')}`;
        const taskType = parsed.taskType || (ctx.options.taskType === 'chat' ? 'chat' : 'general');
        const messageKey = ctx.messageId || ctx.interactionId || `interaction_${Date.now()}`;

        this._uow((repos) => {
            repos.projects.ensure({ projectId, name: `Gateway ${binding.ownerId}`.slice(0, 200) });
            repos.tasks.createRich({
                taskId,
                projectId,
                ownerId: binding.ownerId,
                workspaceId: context.workspaceId,
                title: prompt.slice(0, 120),
                goal: prompt,
                status: 'pending',
                metadata: {
                    prompt,
                    runtime: ctx.options.runtime || 'fake_runtime',
                    taskType,
                    entry: ctx.platform,
                    gateway: {
                        guildId: ctx.guildId, channelId: ctx.channelId,
                        userId: ctx.userId, messageId: ctx.messageId, interactionId: ctx.interactionId,
                        gatewaySessionKey: ctx.gatewaySessionKey, eventKey: ctx.eventKey
                    }
                }
            });
            repos.gatewayMessages.record({
                platform: ctx.platform,
                guildId: ctx.guildId,
                channelId: ctx.channelId,
                messageId: messageKey,
                taskId,
                ownerId: binding.ownerId,
                gatewaySessionKey: ctx.gatewaySessionKey,
                eventKey: ctx.eventKey
            });
            repos.events.append({
                taskId,
                eventType: 'gateway_task_created',
                payload: { platform: ctx.platform, channelId: ctx.channelId, userId: ctx.userId, taskType }
            });
        });

        let dispatch = null;
        let dispatchError = null;
        try {
            dispatch = await this._entry().dispatchTask({
                taskId,
                ownerId: binding.ownerId,
                wait: ctx.dispatchWait === true
            });
        } catch (error) {
            dispatchError = { code: error.code || 'DISPATCH_ERROR', message: error.message };
            if (this.logger && this.logger.error) {
                this.logger.error('[Gateway] dispatch failed:', error && error.message);
            }
        }

        const snapshot = buildTaskSnapshot({ db: this.db, taskId, ownerId: binding.ownerId });
        let statusText = renderTaskStatus(snapshot);
        if (dispatchError) statusText += `\n派遣錯誤：${truncate(dispatchError.message, 200)}`;
        else if (dispatch && dispatch.reason && dispatch.executed === null) {
            statusText += `\n派遣：${dispatch.status || dispatch.reason}`;
        }
        if (this.publisher) {
            const mapping = this._uow((repos) => repos.gatewayMessages.getByTask(taskId));
            const published = await this.publisher.publish({
                channelId: ctx.channelId, taskId, content: statusText, mapping, force: true
            });
            if (published && published.messageId && mapping) {
                this._uow((repos) => repos.gatewayMessages.setStatusMessage(taskId, published.messageId));
            }
            this._recordDelivery({
                deliveryKey: `${ctx.eventKey || `task:${taskId}`}:status`,
                gatewaySessionKey: ctx.gatewaySessionKey,
                eventKey: ctx.eventKey,
                taskId,
                platform: ctx.platform,
                guildId: ctx.guildId,
                channelId: ctx.channelId,
                messageKind: 'status',
                discordMessageId: (published && published.messageId) || null,
                status: published && published.error ? 'failed' : (published && published.skipped ? 'skipped' : 'sent'),
                failureReason: published && published.error ? published.error : null
            });
        }
        if (ctx.dispatchWait !== true) this._watchTask(binding, taskId);
        if (ctx.dispatchWait === true) this._syncArtifacts(binding, taskId);
        return {
            taskId,
            content: `已建立 Task ${taskId}\n${statusText}`,
            dispatch: dispatch ? { status: dispatch.status || null, reason: dispatch.reason || null, deduped: !!dispatch.deduped } : null,
            dispatchError
        };
    }

    _list(binding) {
        const tasks = this._uow((repos) => repos.tasks.list({ ownerId: binding.ownerId, limit: 10 }));
        if (!tasks.length) return { content: '目前沒有 Task。' };
        const lines = ['最近 Tasks：'];
        for (const task of tasks) {
            lines.push(`• ${task.taskId}｜${task.status}｜${truncate(task.title, 60)}`);
        }
        return { content: truncate(lines.join('\n'), 1900), tasks: tasks.map((t) => ({ taskId: t.taskId, status: t.status })) };
    }

    _status(binding, taskId) {
        const snapshot = buildTaskSnapshot({ db: this.db, taskId, ownerId: binding.ownerId });
        return { taskId, content: renderTaskStatus(snapshot), snapshot };
    }

    /** `/task show` — snapshot plus recent events and artifacts. */
    _show(binding, taskId) {
        const snapshot = buildTaskSnapshot({ db: this.db, taskId, ownerId: binding.ownerId });
        const lines = [renderTaskStatus(snapshot)];
        if (snapshot.events.length) {
            lines.push('', '最近事件：');
            for (const event of snapshot.events.slice(0, 8)) lines.push(`• ${event.at}｜${event.type}`);
        }
        if (snapshot.artifacts.length) {
            lines.push('', '產出檔案：');
            for (const item of snapshot.artifacts.slice(0, 8)) lines.push(`• ${item.relPath}（${item.sizeBytes} bytes）`);
        }
        return { taskId, content: truncate(lines.join('\n'), 1900), snapshot };
    }

    /** `/status` — owner-scoped Gateway overview, never a Task lookup. */
    _overview(binding) {
        const counts = this._uow((repos) => {
            const db = repos.tasks._getDb();
            return db.prepare(`
                SELECT status, COUNT(*) AS c FROM tasks WHERE owner_id = ? GROUP BY status
            `).all(binding.ownerId);
        });
        const queue = buildQueueSnapshot({ db: this.db, ownerId: binding.ownerId });
        const workers = buildWorkerSnapshot({ db: this.db, ownerId: binding.ownerId });
        const byStatus = {};
        for (const row of counts) byStatus[row.status] = row.c;
        const taskTotal = Object.values(byStatus).reduce((sum, n) => sum + n, 0);
        const active = (byStatus.running || 0) + (byStatus.pending || 0) + (byStatus.blocked || 0) + (byStatus.handoff || 0);
        const lines = [
            'Stella / Project Comet 狀態',
            `Tasks：${taskTotal}（active ${active}）`,
            `  pending ${byStatus.pending || 0}・running ${byStatus.running || 0}・completed ${byStatus.completed || 0}・failed ${byStatus.failed || 0}・cancelled ${byStatus.cancelled || 0}`,
            `Queue：${queue.queue.length} active`,
            `Workers：${workers.workers.filter((w) => w.status === 'enabled').length} enabled / ${workers.workers.length} total`,
            `Project：${binding.projectId}｜Workspace：${binding.workspaceId}`,
            '（模型僅顯示 Profile 選擇，不表示已載入或已推論）'
        ];
        return { content: truncate(lines.join('\n'), 1900), overview: { byStatus, queue: queue.queue.length, workers: workers.workers.length } };
    }

    /** `/worker status` — one Worker detail, owner scoped. */
    _workerStatus(binding, workerId) {
        const snapshot = buildWorkerSnapshot({ db: this.db, ownerId: binding.ownerId });
        if (!workerId) return this._workers(binding);
        const worker = snapshot.workers.find((w) => w.workerId === workerId || w.name === workerId);
        if (!worker) throw gatewayError(404, 'GATEWAY_WORKER_NOT_FOUND', '找不到此 Worker');
        const recent = snapshot.recentDispatches
            .filter((d) => d.workerId === worker.workerId)
            .slice(0, 5);
        const lines = [
            `Worker ${worker.name}（${worker.status}）`,
            `ID：${worker.workerId}`,
            `Runtime：${worker.runtime}｜Version：v${worker.version}`,
            `Capabilities：${worker.capabilities.join(', ') || '-'}`,
            `Task Types：${worker.taskTypes.join(', ') || '-'}`
        ];
        if (recent.length) {
            lines.push('最近派遣：');
            for (const d of recent) lines.push(`• ${d.taskId}｜${d.status}｜${d.model || '未選模型'}`);
        }
        return { workerId: worker.workerId, worker, content: truncate(lines.join('\n'), 1900) };
    }

    _logs(binding, taskId) {
        const snapshot = buildTaskSnapshot({ db: this.db, taskId, ownerId: binding.ownerId });
        if (!snapshot.events.length) return { taskId, content: '此 Task 尚無事件紀錄。' };
        const lines = [`Task ${taskId} 最近事件：`];
        for (const event of snapshot.events.slice(0, 10)) {
            lines.push(`• ${event.at}｜${event.type}`);
        }
        return { taskId, content: truncate(lines.join('\n'), 1900), events: snapshot.events };
    }

    async _pause(binding, taskId) {
        this._requireOwner(binding, '暫停 Task');
        const task = this._task(binding, taskId);
        if (['completed', 'failed', 'cancelled'].includes(task.status)) {
            throw gatewayError(409, 'GATEWAY_TASK_TERMINAL', `Task 已 ${task.status}，不能暫停`);
        }
        const engine = this._entry()._orchestratorInstance().engine;
        if (engine && engine.inFlight && engine.inFlight.has(taskId)) {
            throw gatewayError(409, 'GATEWAY_PAUSE_IN_FLIGHT', 'Task 正在執行中，請在 attempt 邊界暫停或先取消');
        }
        const active = this._uow((repos) => repos.engine.queue.getActiveForTask(taskId));
        if (active && active.status === 'leased') {
            throw gatewayError(409, 'GATEWAY_PAUSE_LEASED', 'Queue 已被 worker 租用，請等 attempt 結束');
        }
        if (active) {
            try { this._entry()._orchestratorInstance().engine.queue.cancel(active.queueId, { reason: 'paused_by_operator' }); } catch { /* already terminal */ }
        }
        const moved = this._uow((repos) => repos.tasks.updateCas({
            taskId,
            ownerId: binding.ownerId,
            expected: { expectedStatus: task.status },
            patch: { status: 'paused' }
        }));
        if (moved.missing || moved.conflict) throw gatewayError(409, 'GATEWAY_TASK_CHANGED', 'Task 狀態已改變，請重試');
        const snapshot = buildTaskSnapshot({ db: this.db, taskId, ownerId: binding.ownerId });
        return { taskId, content: `已暫停（保留 Checkpoint／進度）\n${renderTaskStatus(snapshot)}`, snapshot };
    }

    async _resume(binding, taskId) {
        this._requireOwner(binding, '恢復 Task');
        const task = this._task(binding, taskId);
        if (task.status !== 'paused') throw gatewayError(409, 'GATEWAY_NOT_PAUSED', `Task 目前是 ${task.status}，不是 paused`);
        const moved = this._uow((repos) => repos.tasks.updateCas({
            taskId,
            ownerId: binding.ownerId,
            expected: { expectedStatus: 'paused' },
            patch: { status: 'running' }
        }));
        if (moved.missing || moved.conflict) throw gatewayError(409, 'GATEWAY_TASK_CHANGED', 'Task 狀態已改變，請重試');
        const dispatch = await this._entry().dispatchTask({ taskId, ownerId: binding.ownerId, wait: false });
        this._watchTask(binding, taskId);
        const snapshot = buildTaskSnapshot({ db: this.db, taskId, ownerId: binding.ownerId });
        return {
            taskId,
            content: `已恢復並重新排入派遣（${dispatch.status || dispatch.reason || 'queued'}）\n${renderTaskStatus(snapshot)}`,
            dispatch: { status: dispatch.status || null, reason: dispatch.reason || null, deduped: !!dispatch.deduped },
            snapshot
        };
    }

    async _cancel(binding, taskId) {
        this._requireOwner(binding, '取消 Task');
        const task = this._task(binding, taskId);
        if (['completed', 'failed', 'cancelled'].includes(task.status)) {
            throw gatewayError(409, 'GATEWAY_TASK_TERMINAL', `Task 已 ${task.status}，不能取消`);
        }
        const engine = this._entry()._orchestratorInstance().engine;
        const result = await engine.cancelTask({ taskId, ownerId: binding.ownerId, reason: 'cancelled_from_gateway' });
        const snapshot = buildTaskSnapshot({ db: this.db, taskId, ownerId: binding.ownerId });
        return {
            taskId,
            content: `已要求取消（資料保留）\n${renderTaskStatus(snapshot)}`,
            cancel: { inFlight: !!result.inFlight, cancelRequested: !!result.cancelRequested },
            snapshot
        };
    }

    async _redispatch(binding, taskId) {
        this._requireOwner(binding, '重新派遣');
        const task = this._task(binding, taskId);
        const active = this._uow((repos) => repos.engine.queue.getActiveForTask(taskId));
        if (active) throw gatewayError(409, 'GATEWAY_TASK_ACTIVE', 'Task 仍有 active queue，不能重新派遣');
        if (!['failed', 'cancelled', 'completed'].includes(task.status)) {
            throw gatewayError(409, 'GATEWAY_NOT_REDISPATCHABLE', '只有已結束的 Task 可以重新派遣');
        }
        const prompt = (task.metadata && task.metadata.prompt) || task.goal;
        const newTaskId = `task_${crypto.randomBytes(12).toString('hex')}`;
        this._uow((repos) => {
            repos.tasks.createRich({
                taskId: newTaskId,
                projectId: binding.projectId,
                ownerId: binding.ownerId,
                workspaceId: binding.workspaceId,
                title: task.title,
                goal: task.goal,
                status: 'pending',
                metadata: {
                    prompt,
                    runtime: (task.metadata && task.metadata.runtime) || 'fake_runtime',
                    taskType: (task.metadata && task.metadata.taskType) || 'general',
                    entry: 'gateway',
                    redispatchedFrom: taskId
                }
            });
            repos.events.append({
                taskId: newTaskId,
                eventType: 'gateway_redispatched',
                payload: { fromTaskId: taskId, platform: 'gateway' }
            });
        });
        const dispatch = await this._entry().dispatchTask({ taskId: newTaskId, ownerId: binding.ownerId, wait: false });
        this._watchTask(binding, newTaskId);
        return {
            taskId: newTaskId,
            content: `已建立新的派遣 Task ${newTaskId}（來源 ${taskId}）\n狀態：${dispatch.status || dispatch.reason || 'queued'}`,
            fromTaskId: taskId,
            dispatch: { status: dispatch.status || null, reason: dispatch.reason || null }
        };
    }

    /** Recover status editors after a process restart (durable message mappings). */
    recoverStatusWatchers({ limit = 50 } = {}) {
        const rows = this._uow((repos) => repos.tasks._getDb().prepare(`
            SELECT gm.task_id, gm.owner_id
            FROM gateway_messages gm JOIN tasks t ON t.task_id = gm.task_id
            WHERE t.status NOT IN ('completed','failed','cancelled')
            ORDER BY gm.updated_at DESC LIMIT ?
        `).all(Math.min(Math.max(Number(limit) || 50, 1), 200)));
        for (const row of rows) {
            this._watchTask({ ownerId: row.owner_id }, row.task_id);
        }
        return { recovered: rows.length };
    }

    _syncArtifacts(binding, taskId) {
        try {
            const task = this._uow((repos) => repos.tasks.getByOwner(taskId, binding.ownerId));
            if (!task || !task.workspaceId) return [];
            return this.artifacts.syncTask(taskId, binding.ownerId, {
                projectId: task.projectId, workspaceId: task.workspaceId
            });
        } catch {
            return [];
        }
    }

    _artifacts(parsed, ctx) {
        const { binding, context } = ctx;
        const taskId = parsed.taskId || ctx.options.taskId;
        const task = this._task(binding, taskId);
        const items = this.artifacts.list(taskId, binding.ownerId, {
            projectId: task.projectId, workspaceId: task.workspaceId || context.workspaceId
        });
        if (!items.length) return { taskId, artifacts: [], content: `Task ${taskId} 沒有已登錄的產出檔案。` };
        const lines = [`Task ${taskId} 產出檔案（${items.length}）：`];
        for (const item of items.slice(0, 10)) {
            lines.push(`• ${item.relPath}（${item.sizeBytes} bytes）${item.downloadUrl ? `\n  ${item.downloadUrl}` : ''}`);
        }
        if (!this.artifacts._secret()) lines.push('（未設定 GATEWAY_ARTIFACT_SECRET，僅顯示中繼資料，不提供下載連結）');
        return { taskId, artifacts: items, content: truncate(lines.join('\n'), 1900) };
    }

    _project(parsed, ctx) {
        const { binding, context } = ctx;
        const rows = this._uow((repos) => repos.gatewayBindings.listForUser({
            platform: ctx.platform, guildId: ctx.guildId, userId: ctx.userId
        })).filter((b) => b.ownerId === binding.ownerId);
        const projects = [];
        const seen = new Set();
        for (const row of rows) {
            if (seen.has(row.projectId)) continue;
            seen.add(row.projectId);
            const project = this._uow((repos) => repos.projects.getById(row.projectId));
            projects.push({
                projectId: row.projectId, name: project ? project.name : row.projectId,
                workspaceId: row.projectId === context.projectId ? context.workspaceId : row.workspaceId
            });
        }
        if (!parsed.sub || parsed.sub === 'list' || parsed.sub === 'current') {
            if (parsed.sub === 'current') {
                const current = projects.find((p) => p.projectId === context.projectId) || projects[0];
                return { content: current ? `目前 Project：${current.projectId}（${current.name}）` : '沒有可用的 Project。', current, projects };
            }
            return {
                content: projects.length
                    ? ['可用 Projects：', ...projects.map((p) => `• ${p.projectId}｜${p.name}`)].join('\n')
                    : '沒有可用的 Project。',
                projects
            };
        }
        if (parsed.sub !== 'switch') throw gatewayError(400, 'GATEWAY_PROJECT_COMMAND', '用法：/project list|current|switch <id>');
        this._requireOwner(binding, '切換 Project');
        const targetId = parsed.projectId || ctx.options.projectId;
        if (!targetId) throw gatewayError(400, 'GATEWAY_PROJECT_REQUIRED', '需要 project id');
        const target = projects.find((p) => p.projectId === targetId);
        if (!target) throw gatewayError(403, 'GATEWAY_PROJECT_FORBIDDEN', '此使用者沒有該 Project 的授權綁定');
        const workspaceId = ctx.options.workspaceId || target.workspaceId;
        const workspace = this._uow((repos) => repos.workspaces.getById(workspaceId));
        if (!workspace || workspace.projectId !== targetId || (workspace.ownerId && workspace.ownerId !== binding.ownerId)) {
            throw gatewayError(403, 'GATEWAY_WORKSPACE_FORBIDDEN', 'Workspace 不屬於此 Project 或 owner');
        }
        const next = this._uow((repos) => repos.gatewaySessions.upsert({
            ...this._scope({ platform: ctx.platform, guildId: ctx.guildId, channelId: ctx.channelId, userId: ctx.userId }),
            ownerId: binding.ownerId, projectId: targetId, workspaceId,
            sessionId: context.projectId === targetId ? context.sessionId : null
        }));
        this._audit(binding, 'project.switch', targetId, 'ok', { workspaceId, sessionId: next.sessionId });
        return { content: `已切換至 Project ${targetId}\nWorkspace：${workspaceId}\nSession：${next.sessionId}`, context: next };
    }

    _workspace(parsed, ctx) {
        const { binding, context } = ctx;
        const rows = this._uow((repos) => repos.workspaces.listByProject(context.projectId))
            .filter((w) => !w.ownerId || w.ownerId === binding.ownerId);
        if (!parsed.sub || parsed.sub === 'list' || parsed.sub === 'current') {
            if (parsed.sub === 'current') {
                const current = rows.find((w) => w.workspaceId === context.workspaceId);
                return { content: current ? `目前 Workspace：${current.workspaceId}（${current.name}）` : '目前沒有 Workspace。', current };
            }
            return {
                content: rows.length
                    ? ['可用 Workspaces：', ...rows.map((w) => `• ${w.workspaceId}｜${w.name}`)].join('\n')
                    : '此 Project 沒有可用的 Workspace。',
                workspaces: rows.map((w) => ({ workspaceId: w.workspaceId, name: w.name }))
            };
        }
        if (parsed.sub !== 'switch') throw gatewayError(400, 'GATEWAY_WORKSPACE_COMMAND', '用法：/workspace list|current|switch <id>');
        this._requireOwner(binding, '切換 Workspace');
        const targetId = parsed.workspaceId || ctx.options.workspaceId;
        if (!targetId) throw gatewayError(400, 'GATEWAY_WORKSPACE_REQUIRED', '需要 workspace id');
        const target = rows.find((w) => w.workspaceId === targetId);
        if (!target) throw gatewayError(403, 'GATEWAY_WORKSPACE_FORBIDDEN', 'Workspace 不存在、不屬於此 Project 或 owner');
        const next = this._uow((repos) => repos.gatewaySessions.upsert({
            ...this._scope({ platform: ctx.platform, guildId: ctx.guildId, channelId: ctx.channelId, userId: ctx.userId }),
            ownerId: binding.ownerId, projectId: context.projectId, workspaceId: targetId,
            sessionId: context.sessionId
        }));
        this._audit(binding, 'workspace.switch', targetId, 'ok', { projectId: context.projectId });
        return { content: `已切換 Workspace：${targetId}`, context: next };
    }

    /** `/workspace repo status|clone <url>|attach <path>` — owner only. */
    async _workspaceRepo(parsed, ctx) {
        const { binding, context } = ctx;
        this._requireOwner(binding, 'Workspace Repo 操作');
        const { WorkspaceRepoService } = require('../workspaceRepoService');
        const service = new WorkspaceRepoService({ db: this.db, logger: this.logger });
        const workspaceId = ctx.options.workspaceId || context.workspaceId;
        if (parsed.repoSub === 'status') {
            const status = await service.repositoryStatus({ ownerId: binding.ownerId, workspaceId });
            const lines = [`Repo：${workspaceId}｜branch ${status.branch || '-'}`, status.clean ? '工作區乾淨' : `變更 ${status.entries.length} 個檔案`];
            for (const entry of status.entries.slice(0, 10)) lines.push(`• ${entry.code} ${entry.path}`);
            return { workspaceId, content: truncate(lines.join('\n'), 1900), status };
        }
        if (parsed.repoSub === 'clone') {
            if (!parsed.repoArg) throw gatewayError(400, 'REPO_URL_REQUIRED', '用法：/workspace repo clone <url>');
            const out = await service.cloneRepository({ ownerId: binding.ownerId, workspaceId, url: parsed.repoArg });
            this._audit(binding, 'workspace.repo.clone', workspaceId, 'ok', { branch: out.branch });
            return { workspaceId, content: `已 clone 至 ${workspaceId}/${out.subdir}（branch ${out.branch || '-'}）`, repo: out };
        }
        if (parsed.repoSub === 'attach') {
            const out = await service.attachRepository({ ownerId: binding.ownerId, workspaceId, repositoryPath: parsed.repoArg || '.' });
            this._audit(binding, 'workspace.repo.attach', workspaceId, 'ok', { branch: out.branch });
            return { workspaceId, content: `已 attach ${workspaceId}/${out.subdir}（branch ${out.branch || '-'}）`, repo: out };
        }
        throw gatewayError(400, 'GATEWAY_WORKSPACE_REPO_COMMAND', '用法：/workspace repo status|clone <url>|attach <path>');
    }

    _proposalAllowed(binding, ctx, proposal) {
        if (!proposal || !proposal.workspaceId) return true;
        const workspace = this._uow((repos) => repos.workspaces.getById(proposal.workspaceId));
        if (!workspace || (workspace.ownerId && workspace.ownerId !== binding.ownerId)) return false;
        return this._uow((repos) => repos.gatewayBindings.listForUser({
            platform: ctx.platform, guildId: ctx.guildId, userId: ctx.userId
        })).some((b) => b.ownerId === binding.ownerId && b.projectId === workspace.projectId);
    }

    async _proposal(parsed, ctx) {
        const { binding } = ctx;
        const proposalId = parsed.proposalId || ctx.options.proposalId;
        if (!proposalId) throw gatewayError(400, 'GATEWAY_PROPOSAL_REQUIRED', '需要 proposal id');
        const proposal = await this.proposals.get({ proposalId, owner: binding.ownerId });
        if (!this._proposalAllowed(binding, ctx, proposal)) {
            throw gatewayError(403, 'GATEWAY_PROPOSAL_FORBIDDEN', 'Proposal 不屬於目前授權的 Project');
        }
        const changes = Array.isArray(proposal.changes) ? proposal.changes : [];
        const paths = changes.map((c) => c.path).filter(Boolean);
        const embeds = [{
            title: `Change Proposal ${proposal.proposalId}`.slice(0, 256),
            color: proposal.status === 'pending' ? 0xf0b429 : 0x2f855a,
            fields: [
                { name: 'Project / Workspace', value: `${binding.projectId} / ${proposal.workspaceId || '-'}`, inline: false },
                { name: '狀態', value: String(proposal.status || 'unknown'), inline: true },
                { name: '變更檔案', value: String(paths.length), inline: true },
                { name: '影響範圍', value: truncate(paths.slice(0, 12).join('\n') || '（無檔案清單）', 900), inline: false },
                { name: '建立時間', value: new Date(proposal.createdAt || Date.now()).toISOString(), inline: false }
            ]
        }];
        const components = binding.role === 'owner' && proposal.status === 'pending' ? [{
            type: 1,
            components: [
                { type: 2, style: 3, label: '核准', custom_id: `proposal:approve:${proposal.proposalId}` },
                { type: 2, style: 4, label: '拒絕', custom_id: `proposal:reject:${proposal.proposalId}` },
                { type: 2, style: 2, label: '查看', custom_id: `proposal:view:${proposal.proposalId}` }
            ]
        }] : [];
        return { proposalId: proposal.proposalId, proposal, embeds, components, content: `Proposal ${proposal.proposalId}｜${proposal.status}｜${paths.length} 個檔案` };
    }

    _workers(binding) {
        const snapshot = buildWorkerSnapshot({ db: this.db, ownerId: binding.ownerId });
        return { content: renderWorkers(snapshot), snapshot };
    }

    _queue(binding) {
        const snapshot = buildQueueSnapshot({ db: this.db, ownerId: binding.ownerId });
        return { content: renderQueue(snapshot), snapshot };
    }

    async _approve(binding, proposalId, ctx = {}) {
        this._requireOwner(binding, '核准操作');
        if (!proposalId) throw gatewayError(400, 'GATEWAY_PROPOSAL_REQUIRED', '需要 proposal id');
        if (!this._proposalAllowed(binding, ctx, await this.proposals.get({ proposalId, owner: binding.ownerId }))) {
            throw gatewayError(403, 'GATEWAY_PROPOSAL_FORBIDDEN', 'Proposal 不屬於目前授權的 Project');
        }
        const proposal = await this.proposals.applyProposal({
            proposalId,
            owner: binding.ownerId,
            workspaceService: undefined
        });
        this._audit(binding, 'proposal.approve', proposalId, 'ok', { status: proposal.status });
        return { proposalId, content: `已核准並套用 ${proposalId}（${proposal.status}）`, proposal };
    }

    async _reject(binding, proposalId, ctx = {}) {
        this._requireOwner(binding, '拒絕操作');
        if (!proposalId) throw gatewayError(400, 'GATEWAY_PROPOSAL_REQUIRED', '需要 proposal id');
        if (!this._proposalAllowed(binding, ctx, await this.proposals.get({ proposalId, owner: binding.ownerId }))) {
            throw gatewayError(403, 'GATEWAY_PROPOSAL_FORBIDDEN', 'Proposal 不屬於目前授權的 Project');
        }
        const proposal = await this.proposals.rejectProposal({ proposalId, owner: binding.ownerId });
        this._audit(binding, 'proposal.reject', proposalId, 'ok', { status: proposal.status });
        return { proposalId, content: `已拒絕 ${proposalId}（${proposal.status}）`, proposal };
    }

    _help() {
        return {
            content: [
                'Stella（Project Comet）指令：',
                '/help｜/status',
                '/task create <內容>｜/task list｜/task show <id>',
                '/task pause|resume|cancel|redispatch <id>',
                '/worker list｜/worker status [worker_id]',
                '/project list|current|switch <id>｜/workspace list|current|switch <id>',
                '/queue｜/proposal <id>｜/approve <proposalId>｜/reject <proposalId>',
                '一般訊息也可直接與 Stella 對話（owner）。'
            ].join('\n')
        };
    }

    _failure(error) {
        const status = error && error.status ? error.status : 500;
        return {
            ok: false,
            status,
            code: (error && error.code) || 'GATEWAY_ERROR',
            error: (error && error.message) || 'Gateway error',
            taskId: (error && error.taskId) || null,
            content: `無法完成：${(error && error.message) || 'Gateway error'}`
        };
    }

    _recordSourceMessage(ctx, taskId, gatewaySessionKey = null) {
        if (!taskId) return null;
        const messageId = ctx.messageId || ctx.interactionId;
        if (!messageId) return null;
        try {
            return this._uow((repos) => repos.gatewayMessages.record({
                platform: ctx.platform,
                guildId: ctx.guildId,
                channelId: ctx.channelId,
                messageId,
                taskId,
                ownerId: ctx.binding.ownerId,
                gatewaySessionKey: gatewaySessionKey || ctx.gatewaySessionKey,
                eventKey: ctx.eventKey
            }));
        } catch (error) {
            if (this.logger && this.logger.warn) {
                this.logger.warn('[Gateway] source message mapping failed:', error && error.message);
            }
            return null;
        }
    }

    /** Persist an outbound delivery without blocking the Task path. */
    _recordDelivery(input) {
        try {
            return this._uow((repos) => repos.gatewayDeliveries.record(input));
        } catch (error) {
            if (this.logger && this.logger.warn) {
                this.logger.warn('[Gateway] delivery audit failed:', error && error.message);
            }
            return null;
        }
    }

    /** Public adapter hook: record one outgoing chunk/status/interaction. */
    recordDelivery(input = {}) {
        return this._recordDelivery(input);
    }
}

module.exports = { GatewayCore, parseCommand, gatewayError };
