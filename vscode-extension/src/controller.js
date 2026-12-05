// Project Comet — Stella controller.
//
// Owns all extension state and turns validated webview messages into formal
// Core HTTP calls. It never opens SQLite, never runs git/npm and never executes
// a Worker locally; Core stays fully usable without VS Code.
const { CoreClient, ApiError } = require('./api');
const { taskDetail, proposalStats, taskStage, stageMeta, selectionLabel, dispatchLabel } = require('./state');

const SECRET_COOKIE = 'comet.sessionCookie';
const STATE_WORKSPACE = 'comet.workspaceId';
const STATE_SOURCE = 'comet.boundSource';

function nowIso() {
    return new Date().toISOString();
}

class CometController {
    constructor({ context, host, clientFactory = null }) {
        this.context = context;
        this.host = host;
        this.clientFactory = clientFactory;
        this.client = this._makeClient();
        this.connected = false;
        this.connecting = false;
        this.username = null;
        this.cookie = null;
        this.lastError = null;
        this.notice = null;
        this.tasks = [];
        this.conversations = [];
        this.activeConversationId = null;
        this.messages = [];
        this.chatPending = false;
        this.selectedTaskId = null;
        this.snapshot = null;
        this.proposals = [];
        this.workers = [];
        this.memories = [];
        this.checkpoints = [];
        this.workspaces = [];
        this.workspace = null;
        this.workspaceRepo = null;
        this.taskFilter = 'all';
        this.taskQuery = '';
        // A new conversation is a *draft*: it has no id until the first message.
        // refresh() must not steal the selection back to an old conversation.
        this.newChatDraft = false;
        this.workerMode = 'auto';
        this.workerId = null;
        this.overview = [];
        // P6 Knowledge Base: sources, search results and the selected source.
        this.knowledgeSources = [];
        this.knowledgeStatus = null;
        this.knowledgeResults = [];
        this.knowledgeQuery = '';
        this.knowledgeSelectedId = null;
        this.knowledgeDetail = null;
        this.knowledgePending = false;
        // P7 sync / backup management (read-only status + explicit actions).
        this.syncStatus = null;
        this.backupList = [];
        this.syncConflicts = [];
        this.syncPending = false;
        // P8 MCP integrations: registry list, selected detail and install plan.
        this.mcpStatus = null;
        this.mcpServers = [];
        this.mcpSelectedId = null;
        this.mcpDetail = null;
        this.mcpPlan = null;
        this.mcpPlans = [];
        this.mcpAssistant = null;
        this.mcpPermissions = [];
        this.mcpAudit = [];
        this.mcpPending = false;
        // P9 voice + worker drivers + brokered approvals + canonical events.
        this.voiceStatus = null;
        this.voicePending = false;
        this.p9Drivers = null;
        this.p9Permissions = [];
        this.p9Events = [];
        this.p9EventTaskId = null;
        this.p9Pending = false;
        // P10 computer use: drivers, sessions, selected session and kill switch.
        this.computerDrivers = null;
        this.computerSessions = [];
        this.computerSelectedId = null;
        this.computerDetail = null;
        this.computerKillSwitch = null;
        this.computerPending = false;
        // P11 cloud app usage: read-only overview, history and collector health.
        this.usageOverview = null;
        this.usageHistory = null;
        this.usageHealth = null;
        this.usagePending = false;
        this.view = null;
        this.timer = null;
        this._startTimer();
    }

    _config() {
        return this.host.workspace.getConfiguration('comet');
    }

    _makeClient() {
        if (this.clientFactory) return this.clientFactory();
        return new CoreClient({ baseUrl: this._config().get('coreUrl', 'http://127.0.0.1:3000') });
    }

    _coreUrl() {
        return this._config().get('coreUrl', 'http://127.0.0.1:3000');
    }

    _settings() {
        const cfg = this._config();
        return {
            coreUrl: this._coreUrl(),
            taskLimit: Number(cfg.get('taskLimit', 20)) || 20,
            refreshIntervalSeconds: Number(cfg.get('refreshIntervalSeconds', 15)) || 0,
            autoBindRepository: cfg.get('autoBindRepository', true) !== false,
            fontSize: cfg.get('fontSize', 'normal') === 'large' ? 'large' : 'normal'
        };
    }

    _startTimer() {
        if (this.timer) clearInterval(this.timer);
        const settings = this._settings();
        if (!settings.refreshIntervalSeconds) return;
        this.timer = setInterval(() => {
            if (this.connected && !this.chatPending) this.refresh({ silent: true }).catch(() => {});
        }, Math.min(Math.max(settings.refreshIntervalSeconds, 5), 300) * 1000);
        if (this.timer.unref) this.timer.unref();
    }

    dispose() {
        if (this.timer) clearInterval(this.timer);
    }

    attachView(view) {
        this.view = view;
        this.pushState();
    }

    setProviders(providers) {
        this.providers = providers;
    }

    buildState() {
        return {
            connection: {
                connected: this.connected,
                connecting: this.connecting,
                username: this.username,
                coreUrl: this._coreUrl(),
                error: this.lastError,
                notice: this.notice,
                at: nowIso()
            },
            workspace: this.workspace ? {
                workspaceId: this.workspace.workspaceId,
                name: this.workspace.name || this.workspace.workspaceId,
                rootPath: this.workspace.rootPath || null,
                branch: this.workspaceRepo ? this.workspaceRepo.branch : null,
                clean: this.workspaceRepo ? this.workspaceRepo.clean : null,
                changed: this.workspaceRepo && Array.isArray(this.workspaceRepo.entries) ? this.workspaceRepo.entries.length : 0
            } : null,
            workspaces: this.workspaces.map((ws) => ({
                workspaceId: ws.workspaceId,
                name: ws.name || ws.workspaceId,
                status: ws.status || 'active'
            })),
            chat: {
                conversations: this.conversations.map((c) => ({
                    conversationId: c.conversationId, title: c.title, updatedAt: c.updatedAt
                })),
                conversationId: this.activeConversationId,
                draft: this.newChatDraft,
                messages: this.messages.slice(-100),
                pending: this.chatPending,
                workerMode: this.workerMode,
                workerId: this.workerId,
                workers: this.workers.map((worker) => ({
                    workerId: worker.workerId,
                    name: worker.name || worker.workerId,
                    status: worker.status,
                    runtime: worker.runtime || null,
                    version: worker.version || null,
                    taskTypes: worker.taskTypes || [],
                    capabilities: worker.capabilities || []
                }))
            },
            tasks: {
                items: this.overview.map((task) => this._taskItem(task)),
                selectedTaskId: this.selectedTaskId,
                detail: this.snapshot ? taskDetail(this.snapshot) : null,
                filter: this.taskFilter,
                query: this.taskQuery
            },
            knowledge: {
                sources: this.knowledgeSources,
                status: this.knowledgeStatus,
                results: this.knowledgeResults,
                query: this.knowledgeQuery,
                selectedSourceId: this.knowledgeSelectedId,
                detail: this.knowledgeDetail,
                pending: this.knowledgePending
            },
            sync: {
                status: this.syncStatus,
                backups: this.backupList,
                conflicts: this.syncConflicts,
                pending: this.syncPending
            },
            voice: {
                status: this.voiceStatus,
                pending: this.voicePending
            },
            workersP9: {
                drivers: this.p9Drivers,
                permissions: this.p9Permissions,
                events: this.p9Events,
                eventTaskId: this.p9EventTaskId,
                pending: this.p9Pending
            },
            computer: {
                drivers: this.computerDrivers,
                sessions: this.computerSessions,
                selectedSessionId: this.computerSelectedId,
                detail: this.computerDetail,
                killSwitch: this.computerKillSwitch,
                pending: this.computerPending
            },
            usage: {
                overview: this.usageOverview,
                history: this.usageHistory,
                health: this.usageHealth,
                pending: this.usagePending
            },
            mcp: {
                status: this.mcpStatus,
                servers: this.mcpServers,
                selectedServerId: this.mcpSelectedId,
                detail: this.mcpDetail,
                plan: this.mcpPlan,
                plans: this.mcpPlans,
                assistant: this.mcpAssistant,
                permissions: this.mcpPermissions,
                audit: this.mcpAudit,
                pending: this.mcpPending
            },
            ui: { fontSize: this._settings().fontSize },
            review: {
                proposals: this.proposals.map((proposal) => ({
                    proposalId: proposal.proposalId,
                    workspaceId: proposal.workspaceId,
                    status: proposal.status,
                    createdAt: proposal.createdAt,
                    stats: proposalStats(proposal),
                    files: (proposal.changes || []).map((c) => ({ path: c.path, operation: c.operation }))
                }))
            },
            more: {
                workers: this.workers.map((w) => ({
                    workerId: w.workerId, name: w.name, status: w.status,
                    runtime: w.runtime || null, version: w.version || null,
                    taskTypes: w.taskTypes || []
                })),
                memories: this.memories.slice(0, 30),
                checkpoints: this.checkpoints.slice(0, 20),
                settings: this._settings()
            }
        };
    }

    /** One Tasks-list card: Task + dispatch + queue + worker/model/run/checkpoint. */
    _taskItem(task) {
        const stage = stageMeta(task);
        const worker = task.worker || null;
        return {
            taskId: task.taskId,
            title: task.title || task.taskId,
            status: task.status,
            stage: stage.stage,
            stageLabel: stage.label,
            stageHint: stage.hint,
            priority: task.priority || 'normal',
            workspaceId: task.workspaceId || null,
            conversationId: task.conversationId || null,
            workerId: worker ? worker.workerId : null,
            workerName: worker ? (worker.name || worker.workerId) : null,
            model: task.model || null,
            selection: task.selection || null,
            selectionLabel: selectionLabel(task.selection, this.workers),
            dispatch: task.dispatch ? { status: task.dispatch.status, label: dispatchLabel(task.dispatch) } : null,
            queue: task.queue || null,
            run: task.run || null,
            checkpoint: task.checkpoint || null,
            updatedAt: task.updatedAt || null,
            createdAt: task.createdAt || null
        };
    }

    pushState() {
        if (this.view && typeof this.view.postState === 'function') this.view.postState(this.buildState());
    }

    setNotice(message, kind = 'info') {
        this.notice = message ? { text: String(message).slice(0, 500), kind } : null;
        this.pushState();
    }

    setError(error) {
        this.lastError = error ? String(error.message || error).slice(0, 500) : null;
        this.pushState();
    }

    async _safe(promise, fallback) {
        try {
            return await promise;
        } catch (error) {
            if (error && error.status === 401) await this.handleUnauthorized();
            return fallback;
        }
    }

    _clearMcpState() {
        this.mcpStatus = null;
        this.mcpServers = [];
        this.mcpSelectedId = null;
        this.mcpDetail = null;
        this.mcpPlan = null;
        this.mcpPlans = [];
        this.mcpAssistant = null;
        this.mcpPermissions = [];
        this.mcpAudit = [];
        this.voiceStatus = null;
        this.p9Drivers = null;
        this.p9Permissions = [];
        this.p9Events = [];
        this.p9EventTaskId = null;
        this.computerDrivers = null;
        this.computerSessions = [];
        this.computerSelectedId = null;
        this.computerDetail = null;
        this.computerKillSwitch = null;
        this.usageOverview = null;
        this.usageHistory = null;
        this.usageHealth = null;
    }

    async handleUnauthorized() {
        this.connected = false;
        this.cookie = null;
        this._clearMcpState();
        this.client.setCookie(null);
        await this.context.secrets.delete(SECRET_COOKIE).catch(() => {});
        this.lastError = 'Session 已失效，請重新登入。';
        this.pushState();
    }

    async initialize() {
        const cookie = await this.context.secrets.get(SECRET_COOKIE);
        if (cookie) {
            this.cookie = cookie;
            this.client.setCookie(cookie);
            try {
                const me = await this.client.me();
                this.connected = true;
                this.username = (me && me.username) || null;
                await this.refresh({ silent: true });
                await this.autoBind();
            } catch (error) {
                this.connected = false;
                this.client.setCookie(null);
                this.cookie = null;
                if (error && error.status === 401) await this.context.secrets.delete(SECRET_COOKIE).catch(() => {});
            }
        }
        this.pushState();
    }

    async connect({ coreUrl, username, password } = {}) {
        this.connecting = true;
        this.lastError = null;
        this.pushState();
        try {
            if (coreUrl) {
                await this._config().update('coreUrl', coreUrl, this.host.ConfigurationTarget.Global);
                this.client = this._makeClient();
            }
            await this.client.health();
            const out = await this.client.loginWithCookie(username, password);
            this.cookie = out.cookie;
            this.client.setCookie(out.cookie);
            await this.context.secrets.store(SECRET_COOKIE, out.cookie);
            this.connected = true;
            this.username = out.username || username;
            this.lastError = null;
            await this.refresh({ silent: true });
            await this.autoBind();
            this.setNotice(`已連線 Project Comet（${this.username}）`, 'success');
        } catch (error) {
            this.connected = false;
            this.lastError = error && error.message ? error.message : '連線失敗';
            this.pushState();
            throw error;
        } finally {
            this.connecting = false;
            this.pushState();
        }
    }

    async promptConnect() {
        const coreUrl = await this.host.window.showInputBox({
            title: 'Project Comet Core URL',
            value: this._coreUrl(),
            prompt: 'Core 必須先啟動（npm start）',
            ignoreFocusOut: true,
            validateInput: (v) => (/^https?:\/\/[^\s]+$/i.test(v) ? null : '請輸入 http:// 或 https:// URL')
        });
        if (!coreUrl) return;
        const username = await this.host.window.showInputBox({ title: 'Project Comet 登入', prompt: 'Core 使用者名稱', ignoreFocusOut: true });
        if (!username) return;
        const password = await this.host.window.showInputBox({ title: 'Project Comet 登入', prompt: '密碼只會送到本機 Core', password: true, ignoreFocusOut: true });
        if (!password) return;
        try {
            await this.connect({ coreUrl: coreUrl.replace(/\/+$/, ''), username: username.trim(), password });
        } catch (error) {
            this.host.window.showErrorMessage(`登入失敗：${error.message}`);
        }
    }

    async setCoreUrl() {
        const url = await this.host.window.showInputBox({
            title: 'Project Comet Core URL',
            value: this._coreUrl(),
            ignoreFocusOut: true,
            validateInput: (v) => (/^https?:\/\/[^\s]+$/i.test(v) ? null : '請輸入 http:// 或 https:// URL')
        });
        if (!url) return;
        const clean = url.replace(/\/+$/, '');
        await this._config().update('coreUrl', clean, this.host.ConfigurationTarget.Global);
        this.client = this._makeClient();
        if (this.cookie) this.client.setCookie(this.cookie);
        this.setNotice(`Core URL 已設為 ${clean}`, 'success');
    }

    async logout() {
        try { await this.client.request('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* best effort */ }
        await this.context.secrets.delete(SECRET_COOKIE).catch(() => {});
        this.client.setCookie(null);
        this.connected = false;
        this.username = null;
        this.cookie = null;
        this.tasks = [];
        this.messages = [];
        this.conversations = [];
        this.activeConversationId = null;
        this.proposals = [];
        this.snapshot = null;
        this.selectedTaskId = null;
        this._clearMcpState();
        this.setNotice('已登出 Project Comet', 'info');
        this.pushState();
    }

    async refresh({ silent = false } = {}) {
        if (!this.connected) {
            this.pushState();
            return;
        }
        const limit = Math.min(Math.max(this._settings().taskLimit, 1), 100);
        const overviewPromise = typeof this.client.tasksOverview === 'function'
            ? this._safe(this.client.tasksOverview(limit), null)
            : Promise.resolve(null);
        const workspaceId = this.workspace ? this.workspace.workspaceId : null;
        const knowledgePromise = typeof this.client.listKnowledgeSources === 'function'
            ? this._safe(this.client.listKnowledgeSources({ workspaceId, limit: 100 }), { sources: [] })
            : Promise.resolve({ sources: [] });
        const knowledgeStatusPromise = typeof this.client.knowledgeStatus === 'function'
            ? this._safe(this.client.knowledgeStatus(), null)
            : Promise.resolve(null);
        const syncPromise = typeof this.client.syncStatus === 'function'
            ? this._safe(this.client.syncStatus(), null)
            : Promise.resolve(null);
        const backupsPromise = typeof this.client.listBackups === 'function'
            ? this._safe(this.client.listBackups(10), { backups: [] })
            : Promise.resolve({ backups: [] });
        const conflictsPromise = typeof this.client.listSyncConflicts === 'function'
            ? this._safe(this.client.listSyncConflicts(20), { conflicts: [] })
            : Promise.resolve({ conflicts: [] });
        const mcpStatusPromise = typeof this.client.mcpStatus === 'function'
            ? this._safe(this.client.mcpStatus(), null)
            : Promise.resolve(null);
        const mcpServersPromise = typeof this.client.listMcpServers === 'function'
            ? this._safe(this.client.listMcpServers(), { servers: [] })
            : Promise.resolve({ servers: [] });
        const [overview, workers, checkpoints, conversations, proposals, memories, workspaces, knowledge, knowledgeStatus, syncStatus, backups, conflicts, mcpStatus, mcpServers] = await Promise.all([
            overviewPromise,
            this._safe(this.client.listWorkers(), { workers: [] }),
            this._safe(this.client.listCheckpoints(), { checkpoints: [] }),
            this._safe(this.client.listConversations(30), { conversations: [] }),
            this._safe(this.client.listProposals('pending'), { proposals: [] }),
            this._safe(this.client.listMemory(20), { memories: [] }),
            this._safe(this.client.listWorkspaces(), { workspaces: [] }),
            knowledgePromise,
            knowledgeStatusPromise,
            syncPromise,
            backupsPromise,
            conflictsPromise,
            mcpStatusPromise,
            mcpServersPromise
        ]);
        // Compatibility: an older Core has no /tasks/overview; fall back to the
        // plain Task list so the sidebar still works (without dispatch detail).
        const taskRows = overview && Array.isArray(overview.tasks)
            ? overview.tasks
            : await this._safe(this.client.listTasks(limit), { tasks: [] }).then((out) => (Array.isArray(out.tasks) ? out.tasks : []));
        this.overview = taskRows;
        this.tasks = taskRows;
        this.workers = Array.isArray(workers.workers) ? workers.workers : [];
        this.checkpoints = Array.isArray(checkpoints.checkpoints) ? checkpoints.checkpoints : [];
        this.conversations = Array.isArray(conversations.conversations) ? conversations.conversations : [];
        this.proposals = Array.isArray(proposals.proposals) ? proposals.proposals : [];
        this.memories = Array.isArray(memories.memories) ? memories.memories
            : (Array.isArray(memories.entries) ? memories.entries : []);
        this.workspaces = Array.isArray(workspaces.workspaces) ? workspaces.workspaces : [];
        this.knowledgeSources = Array.isArray(knowledge.sources) ? knowledge.sources : [];
        this.knowledgeStatus = knowledgeStatus || null;
        this.syncStatus = syncStatus || null;
        this.backupList = Array.isArray(backups.backups) ? backups.backups : [];
        this.syncConflicts = Array.isArray(conflicts.conflicts) ? conflicts.conflicts : [];
        this.mcpStatus = mcpStatus || null;
        this.mcpServers = Array.isArray(mcpServers.servers) ? mcpServers.servers : [];
        if (this.mcpSelectedId && !this.mcpServers.some((s) => s.serverId === this.mcpSelectedId)) {
            this.mcpSelectedId = null;
            this.mcpDetail = null;
        }
        if (this.mcpSelectedId) {
            const detail = await this._safe(this.client.getMcpServer(this.mcpSelectedId), null);
            this.mcpDetail = detail ? detail.server : null;
        }
        if (this.knowledgeSelectedId && !this.knowledgeSources.some((s) => s.sourceId === this.knowledgeSelectedId)) {
            this.knowledgeSelectedId = null;
            this.knowledgeDetail = null;
        }
        if (this.activeConversationId && !this.conversations.some((c) => c.conversationId === this.activeConversationId)) {
            this.activeConversationId = null;
            this.newChatDraft = true;
            this.messages = [];
        }
        if (!this.activeConversationId && !this.newChatDraft && this.conversations.length) {
            this.activeConversationId = this.conversations[0].conversationId;
        }
        if (this.activeConversationId) await this._loadMessages(this.activeConversationId);
        else if (this.newChatDraft) this.messages = [];
        if (this.selectedTaskId) await this._loadSnapshot(this.selectedTaskId);
        await this._loadWorkspaceRepo();
        await this.refreshP9({ silent: true });
        await this.refreshComputer({ silent: true });
        await this.refreshUsage({ silent: true });
        this.pushState();
    }

    async refreshP9({ silent = true } = {}) {
        if (!this.connected) return;
        // Older test doubles / partial clients may predate P9; skip safely.
        if (typeof this.client.voiceStatus !== 'function') return;
        this.voiceStatus = await this._safe(this.client.voiceStatus(), null);
        const drivers = await this._safe(this.client.listDrivers(), null);
        this.p9Drivers = drivers;
        const pending = await this._safe(this.client.listPermissionRequests('pending'), { requests: [] });
        this.p9Permissions = Array.isArray(pending.requests) ? pending.requests : [];
        if (this.selectedTaskId) {
            const events = await this._safe(this.client.taskEvents(this.selectedTaskId, 0), { events: [] });
            this.p9Events = Array.isArray(events.events) ? events.events : [];
            this.p9EventTaskId = this.selectedTaskId;
        } else {
            this.p9Events = [];
            this.p9EventTaskId = null;
        }
        if (!silent) this.pushState();
    }

    async transcribeVoice({ audioBase64, mimeType = 'audio/webm', mode = 'dictate' } = {}) {
        this.voicePending = true;
        this.pushState();
        try {
            const audio = Buffer.from(String(audioBase64 || ''), 'base64');
            if (!audio.length || audio.length > 12 * 1024 * 1024) throw new Error('錄音長度無效或超過 12MB');
            const out = await this.client.transcribeVoice(audio, { mimeType, mode, source: 'vscode' });
            this._postToView({ type: 'voice/result', text: out.transcript || '', mode: out.mode || mode });
            this.setNotice('語音已轉成文字', 'success');
        } catch (error) {
            this.setNotice(`語音辨識失敗：${error.message}`, 'error');
            this._postToView({ type: 'voice/error', message: error.message });
        } finally {
            this.voicePending = false;
            this.pushState();
        }
    }

    async saveVoiceConfig({ provider, model, mode = 'dictate', storeTranscript = false } = {}) {
        try {
            await this.client.saveVoiceConfig({ provider, model, mode, storeTranscript });
            await this.refreshP9({ silent: false });
            this.setNotice('語音設定已更新', 'success');
        } catch (error) { this.setNotice(`語音設定失敗：${error.message}`, 'error'); }
    }

    async promptVoiceCredential() {
        const apiKey = await this.host.window.showInputBox({
            title: 'Typeless API Key',
            prompt: '金鑰只送到本機 Core 的加密 SecretStore，不會存在 webview 或設定檔',
            password: true,
            ignoreFocusOut: true
        });
        if (!apiKey) return;
        try {
            await this.client.saveVoiceCredential(apiKey);
            await this.refreshP9({ silent: false });
            this.setNotice('Typeless 金鑰已儲存（僅顯示 fingerprint）', 'success');
        } catch (error) { this.setNotice(`金鑰儲存失敗：${error.message}`, 'error'); }
    }

    async refreshComputer({ silent = true } = {}) {
        if (!this.connected) return;
        if (typeof this.client.computerDrivers !== 'function') return;
        const [drivers, sessions, killSwitch] = await Promise.all([
            this._safe(this.client.computerDrivers(), null),
            this._safe(this.client.listComputerSessions(), { sessions: [] }),
            this._safe(this.client.computerKillSwitch(), null)
        ]);
        this.computerDrivers = drivers;
        this.computerSessions = Array.isArray(sessions.sessions) ? sessions.sessions : [];
        this.computerKillSwitch = killSwitch;
        if (this.computerSelectedId
            && !this.computerSessions.some((s) => s.sessionId === this.computerSelectedId)) {
            this.computerSelectedId = null;
            this.computerDetail = null;
        }
        if (!this.computerSelectedId && this.computerSessions.length) {
            this.computerSelectedId = this.computerSessions[0].sessionId;
        }
        if (this.computerSelectedId) {
            this.computerDetail = await this._safe(this.client.getComputerSession(this.computerSelectedId), null);
        }
        if (!silent) this.pushState();
    }

    async selectComputerSession(sessionId) {
        this.computerSelectedId = sessionId || null;
        this.computerDetail = null;
        if (this.computerSelectedId) {
            this.computerDetail = await this._safe(this.client.getComputerSession(this.computerSelectedId), null);
        }
        this.pushState();
    }

    async controlComputerSession(sessionId, action) {
        this.computerPending = true;
        this.pushState();
        try {
            await this.client.computerSessionControl(sessionId, action);
            await this.refreshComputer({ silent: true });
            const labels = { start: '已啟動', pause: '已暫停', resume: '已繼續', cancel: '已取消', recover: '已嘗試恢復' };
            this.setNotice(`${labels[action] || '已更新'} ${sessionId}`, 'success');
        } catch (error) {
            this.setNotice(`操作失敗：${error.message}`, 'error');
        } finally {
            this.computerPending = false;
            this.pushState();
        }
    }

    async decideComputerAction({ actionId, decision } = {}) {
        if (decision === 'approve') {
            const pick = await this.host.window.showWarningMessage(
                '這會允許一次精確的 Computer Use 操作（核准內容已綁定，不能擴大或重複使用）。',
                { modal: true }, '核准一次', '取消'
            );
            if (pick !== '核准一次') return;
        }
        this.computerPending = true;
        this.pushState();
        try {
            if (decision === 'approve') await this.client.approveComputerAction(actionId);
            else await this.client.denyComputerAction(actionId);
            await this.refreshComputer({ silent: true });
            this.setNotice(decision === 'approve' ? '已核准一次操作' : '已拒絕操作', 'success');
        } catch (error) {
            this.setNotice(`核准處理失敗：${error.message}`, 'error');
        } finally {
            this.computerPending = false;
            this.pushState();
        }
    }

    async openComputerArtifact(artifactId) {
        try {
            const out = await this.client.computerArtifact(artifactId, true);
            const artifact = out && out.artifact;
            if (!artifact) throw new Error('找不到 Artifact');
            if (!/^image\//.test(artifact.contentType || '')) {
                this.setNotice('此 Artifact 不是圖片，僅顯示中繼資料（不下載原始內容）', 'warning');
                return;
            }
            this._postToView({
                type: 'computer/artifact',
                artifact,
                dataUrl: `data:${artifact.contentType};base64,${out.contentBase64}`
            });
        } catch (error) {
            this.setNotice(`無法讀取 Artifact：${error.message}`, 'error');
        }
    }

    async refreshUsage({ silent = true } = {}) {
        if (!this.connected) return;
        if (typeof this.client.usageOverview !== 'function') return;
        const [overview, history, health] = await Promise.all([
            this._safe(this.client.usageOverview(), null),
            this._safe(this.client.usageHistory(7), null),
            this._safe(this.client.usageHealth(), null)
        ]);
        this.usageOverview = overview;
        this.usageHistory = history;
        this.usageHealth = health;
        if (!silent) this.pushState();
    }

    async refreshUsageProvider(providerId = null) {
        if (typeof this.client.refreshUsageProvider !== 'function') return;
        this.usagePending = true;
        this.pushState();
        try {
            if (providerId) await this.client.refreshUsageProvider(providerId);
            await this.refreshUsage({ silent: true });
            this.setNotice(providerId ? `已重新採集 ${providerId}` : '已重新採集用量', 'success');
        } catch (error) {
            this.setNotice(`用量採集失敗：${error.message}`, 'error');
        } finally {
            this.usagePending = false;
            this.pushState();
        }
    }

    async setUsageProviderEnabled(providerId, enabled) {
        if (typeof this.client.setUsageProvider !== 'function') return;
        try {
            await this.client.setUsageProvider(providerId, { enabled });
            await this.refreshUsage({ silent: true });
            this.setNotice(enabled ? `已啟用 ${providerId}` : `已停用 ${providerId}`, 'success');
        } catch (error) {
            this.setNotice(`設定失敗：${error.message}`, 'error');
        }
        this.pushState();
    }

    async setComputerKillSwitch(engaged, reason = null) {
        try {
            if (engaged) {
                const pick = await this.host.window.showWarningMessage(
                    '啟動 Kill Switch 會立即停止所有 Computer Use 工作階段。',
                    { modal: true }, '啟動', '取消'
                );
                if (pick !== '啟動') return;
            }
            await this.client.setComputerKillSwitch(engaged, reason);
            await this.refreshComputer({ silent: true });
            this.setNotice(engaged ? 'Kill Switch 已啟動' : 'Kill Switch 已解除', 'success');
        } catch (error) {
            this.setNotice(`Kill Switch 操作失敗：${error.message}`, 'error');
        }
    }

    async decidePermission({ requestId, decision, remember = false } = {}) {
        try {
            if (decision === 'approve') await this.client.approvePermission(requestId, remember === true);
            else await this.client.denyPermission(requestId);
            await this.refreshP9({ silent: false });
            this.setNotice(decision === 'approve' ? '已核准這次操作' : '已拒絕這次操作', 'success');
        } catch (error) { this.setNotice(`核准處理失敗：${error.message}`, 'error'); }
    }

    async probeWorker(workerId) {
        this.p9Pending = true;
        this.pushState();
        try {
            const out = await this.client.probeWorker(workerId);
            await this.refreshP9({ silent: false });
            this.setNotice(out.probe && out.probe.available ? 'Worker Driver 可用' : 'Worker Driver 無法啟動', out.probe && out.probe.available ? 'success' : 'warning');
        } catch (error) { this.setNotice(`探測失敗：${error.message}`, 'error'); }
        finally { this.p9Pending = false; this.pushState(); }
    }

    _postToView(message) {
        const sidebar = this.providers && this.providers.sidebar;
        if (sidebar && typeof sidebar.postMessage === 'function') sidebar.postMessage(message);
    }

    async _loadMessages(conversationId) {
        const out = await this._safe(this.client.conversationMessages(conversationId, 100), { messages: [] });
        this.messages = Array.isArray(out.messages) ? out.messages : [];
    }

    async _loadSnapshot(taskId) {
        const out = await this._safe(this.client.getSnapshot(taskId), null);
        this.snapshot = out;
    }

    async _loadWorkspaceRepo() {
        if (!this.workspace) {
            this.workspaceRepo = null;
            return;
        }
        this.workspaceRepo = await this._safe(this.client.workspaceRepo(this.workspace.workspaceId), null);
    }

    _folderPath() {
        const folders = this.host.workspace.workspaceFolders;
        if (!folders || !folders.length) return null;
        return folders[0] && folders[0].uri ? folders[0].uri.fsPath : null;
    }

    /** Detect the open repository and bind it through Core (clone/reuse). */
    async autoBind({ force = false } = {}) {
        if (!this.connected || !this._settings().autoBindRepository) return null;
        const folder = this._folderPath();
        if (!folder) return null;
        const previousSource = this.context.workspaceState.get(STATE_SOURCE, null);
        if (!force && previousSource === folder && this.workspace) return this.workspace;
        try {
            const bound = await this.client.resolveWorkspace(folder, this.host.workspace.name || null);
            this.workspace = {
                workspaceId: bound.workspaceId,
                name: bound.name || bound.workspaceId,
                rootPath: bound.rootPath || null
            };
            this.workspaceRepo = bound.repository || null;
            this.workspaces = (await this._safe(this.client.listWorkspaces(), { workspaces: [] })).workspaces || this.workspaces;
            await this.context.workspaceState.update(STATE_SOURCE, folder);
            await this.context.globalState.update(STATE_WORKSPACE, bound.workspaceId);
            this.setNotice(bound.matched ? `已綁定既有 Workspace：${this.workspace.name}` : `已建立隔離 Workspace：${this.workspace.name}`, 'success');
            return this.workspace;
        } catch (error) {
            this.setNotice(`無法綁定目前 Repository：${error.message}`, 'warning');
            return null;
        }
    }

    async switchWorkspace(workspaceId) {
        const target = this.workspaces.find((ws) => ws.workspaceId === workspaceId);
        if (!target) {
            this.setError(new Error('找不到此 Workspace'));
            return;
        }
        this.workspace = { workspaceId: target.workspaceId, name: target.name || target.workspaceId, rootPath: target.rootPath || null };
        await this.context.globalState.update(STATE_WORKSPACE, workspaceId);
        await this._loadWorkspaceRepo();
        this.setNotice(`已切換 Workspace：${this.workspace.name}`, 'success');
    }

    async selectConversation(conversationId) {
        this.newChatDraft = false;
        this.activeConversationId = conversationId;
        this.messages = [];
        await this._loadMessages(conversationId);
        this.pushState();
    }

    /**
     * Start a draft conversation. Nothing is created on Core until the first
     * message, so pressing "新對話" repeatedly never creates empty conversations.
     */
    newChat() {
        this.newChatDraft = true;
        this.activeConversationId = null;
        this.messages = [];
        this.setNotice('已開始新對話', 'info');
    }

    /** Auto (Orchestrator chooses) or a named worker; Core re-validates either way. */
    selectWorker({ mode = 'auto', workerId = null } = {}) {
        if (mode === 'manual') {
            const worker = this.workers.find((w) => w.workerId === workerId);
            if (!worker) {
                this.setNotice('找不到這個 Worker，請重新整理。', 'warning');
                return;
            }
            this.workerMode = 'manual';
            this.workerId = worker.workerId;
            this.setNotice(`之後建立的任務會指定 Worker「${worker.name || worker.workerId}」`, 'info');
            return;
        }
        this.workerMode = 'auto';
        this.workerId = null;
        this.setNotice('之後建立的任務由 Stella Orchestrator 自動選擇 Worker', 'info');
    }

    setTaskQuery(query) {
        this.taskQuery = String(query || '').slice(0, 100);
        this.pushState();
    }

    async sendChat(text) {
        if (!text || this.chatPending) return;
        if (!this.connected) {
            this.setNotice('請先連線 Core', 'warning');
            return;
        }
        this.chatPending = true;
        this.messages = [...this.messages, {
            messageId: `local-${Date.now()}`, role: 'user', content: text, actions: [], local: true
        }];
        this.pushState();
        try {
            const out = await this.client.chat({
                message: text,
                conversationId: this.activeConversationId,
                taskId: this.selectedTaskId,
                workspaceId: this.workspace ? this.workspace.workspaceId : null,
                workerMode: this.workerMode,
                workerId: this.workerId
            });
            this.newChatDraft = false;
            this.activeConversationId = out.conversation.conversationId;
            this.messages = [];
            await this._loadMessages(this.activeConversationId);
            await this.refresh({ silent: true });
            this.setNotice(null);
        } catch (error) {
            this.messages = this.messages.filter((m) => !m.local);
            this.lastError = error.message;
            this.setNotice(`Stella 無法回覆：${error.message}`, 'error');
        } finally {
            this.chatPending = false;
            this.pushState();
        }
    }

    async selectTask(taskId) {
        this.selectedTaskId = taskId;
        this.snapshot = null;
        if (taskId) await this._loadSnapshot(taskId);
        this.pushState();
    }

    async taskAction(taskId, action) {
        try {
            if (action === 'dispatch') await this.client.dispatchTask(taskId, false);
            else if (action === 'pause') await this.client.pauseTask(taskId);
            else if (action === 'resume') await this.client.resumeTask(taskId);
            else if (action === 'cancel') await this.client.cancelTask(taskId);
            const label = { dispatch: '已派遣', pause: '已暫停', resume: '已繼續', cancel: '已取消', refresh: '已更新' }[action] || '已更新';
            this.setNotice(`${label} ${taskId}`, 'success');
            await this.refresh({ silent: true });
            await this.selectTask(taskId);
        } catch (error) {
            this.setNotice(`操作失敗：${error.message}`, 'error');
        }
    }

    async decideProposal(proposalId, decision) {
        const proposal = this.proposals.find((p) => p.proposalId === proposalId);
        const summary = proposal ? `${proposal.changes.length} 個檔案` : proposalId;
        const verb = decision === 'approve' ? '核准並套用' : '拒絕';
        const pick = await this.host.window.showWarningMessage(
            `確定要${verb} ${summary}？（會寫入該 Workspace，並留下審核紀錄）`,
            { modal: true }, '確定', '取消'
        );
        if (pick !== '確定') return;
        try {
            if (decision === 'approve') await this.client.approveProposal(proposalId);
            else await this.client.rejectProposal(proposalId);
            this.setNotice(`已${decision === 'approve' ? '核准' : '拒絕'} ${proposalId}`, 'success');
            await this.refresh({ silent: true });
        } catch (error) {
            this.setNotice(`審核失敗：${error.message}`, 'error');
        }
    }

    async openProposalDiff(proposalId) {
        try {
            const proposal = await this.client.getProposal(proposalId);
            const changes = Array.isArray(proposal.changes) ? proposal.changes : [];
            if (!changes.length) {
                this.setNotice('此 Proposal 沒有檔案變更', 'warning');
                return;
            }
            let change = changes[0];
            if (changes.length > 1) {
                const pick = await this.host.window.showQuickPick(changes.map((c) => ({
                    label: c.path, description: c.operation, change: c
                })), { title: `Proposal ${proposalId}` });
                if (!pick) return;
                change = pick.change;
            }
            await this.providers.diff.open({
                original: change.oldContent === null || change.oldContent === undefined ? '' : change.oldContent,
                modified: change.newContent === null || change.newContent === undefined ? '' : change.newContent,
                title: `${change.path} · ${proposalId}`,
                language: languageOf(change.path)
            });
        } catch (error) {
            this.setNotice(`無法開啟 Proposal Diff：${error.message}`, 'error');
        }
    }

    async openTaskDiff(taskId, filePath = null) {
        try {
            const diff = await this.client.taskDiff(taskId);
            const entries = Array.isArray(diff.entries) ? diff.entries : [];
            if (!entries.length) {
                this.setNotice('此 Task 的 Workspace 沒有未提交變更', 'info');
                return;
            }
            let path = filePath;
            if (!path) {
                const pick = await this.host.window.showQuickPick(entries.map((e) => ({
                    label: e.path, description: e.code
                })), { title: `Task ${taskId} · 選擇檔案` });
                if (!pick) return;
                path = pick.label;
            }
            const file = await this.client.taskFileDiff(taskId, path);
            await this.providers.diff.open({
                original: file.original || '',
                modified: file.modified || '',
                title: `${path} · ${diff.branch || taskId}`,
                language: file.language || languageOf(path)
            });
        } catch (error) {
            this.setNotice(`無法開啟 Diff：${error.message}`, 'error');
        }
    }

    async openArtifact(taskId, artifactId) {
        try {
            const artifact = await this.client.artifactContent(taskId, artifactId);
            await this.providers.artifact.open({
                name: artifact.relPath || 'artifact.txt',
                content: artifact.content || ''
            });
        } catch (error) {
            this.setNotice(`無法開啟 Artifact：${error.message}`, 'error');
        }
    }

    async checkpointAction(checkpointId, action) {
        if (action === 'resume') {
            const pick = await this.host.window.showWarningMessage(
                `要恢復 Checkpoint ${checkpointId} 並繼續執行嗎？`,
                { modal: true }, '恢復並核准', '取消'
            );
            if (pick !== '恢復並核准') return;
            try {
                await this.client.resumeCheckpoint(checkpointId, { approval: 'approved', workspaceId: this.workspace ? this.workspace.workspaceId : null });
                this.setNotice(`已恢復 ${checkpointId}`, 'success');
                await this.refresh({ silent: true });
            } catch (error) {
                this.setNotice(`恢復失敗：${error.message}`, 'error');
            }
            return;
        }
        try {
            await this.client.cancelCheckpoint(checkpointId);
            this.setNotice(`已取消 ${checkpointId}`, 'success');
            await this.refresh({ silent: true });
        } catch (error) {
            this.setNotice(`取消失敗：${error.message}`, 'error');
        }
    }

    // ---- P6 Knowledge Base ------------------------------------------------

    _knowledgeWorkspaceId() {
        return this.workspace ? this.workspace.workspaceId : null;
    }

    async refreshKnowledge() {
        if (!this.connected) return;
        this.knowledgePending = true;
        this.pushState();
        try {
            const [sources, status] = await Promise.all([
                this._safe(this.client.listKnowledgeSources({ workspaceId: this._knowledgeWorkspaceId(), limit: 100 }), { sources: [] }),
                this._safe(this.client.knowledgeStatus(), null)
            ]);
            this.knowledgeSources = Array.isArray(sources.sources) ? sources.sources : [];
            this.knowledgeStatus = status || null;
            if (this.knowledgeSelectedId) await this.selectKnowledgeSource(this.knowledgeSelectedId, { silent: true });
        } finally {
            this.knowledgePending = false;
            this.pushState();
        }
    }

    async searchKnowledge(query) {
        const value = String(query || '').trim();
        if (!value) return;
        this.knowledgeQuery = value;
        this.knowledgePending = true;
        this.pushState();
        try {
            const out = await this.client.searchKnowledge({
                query: value,
                workspaceId: this._knowledgeWorkspaceId(),
                limit: 20,
                mode: 'auto'
            });
            this.knowledgeResults = Array.isArray(out.results) ? out.results : [];
            this.setNotice(
                this.knowledgeResults.length ? `找到 ${this.knowledgeResults.length} 個知識片段` : '沒有符合的知識',
                this.knowledgeResults.length ? 'success' : 'info'
            );
        } catch (error) {
            this.setNotice(`搜尋知識失敗：${error.message}`, 'error');
        } finally {
            this.knowledgePending = false;
            this.pushState();
        }
    }

    async selectKnowledgeSource(sourceId, { silent = false } = {}) {
        try {
            const source = await this.client.getKnowledgeSource(sourceId);
            let chunks = [];
            const documentId = source.document ? source.document.documentId : null;
            if (documentId) {
                const out = await this.client.knowledgeChunks(documentId, 200);
                chunks = Array.isArray(out.chunks) ? out.chunks : [];
            }
            this.knowledgeSelectedId = sourceId;
            this.knowledgeDetail = { source, chunks };
            if (!silent) this.pushState();
        } catch (error) {
            this.knowledgeSelectedId = null;
            this.knowledgeDetail = null;
            this.setNotice(`無法讀取知識來源：${error.message}`, 'error');
        }
    }

    async reindexKnowledgeSource(sourceId) {
        this.knowledgePending = true;
        this.pushState();
        try {
            const out = await this.client.reindexKnowledgeSource(sourceId);
            this.setNotice(`已重新索引（${out.chunkCount || 0} 個片段）`, 'success');
            await this.refreshKnowledge();
            if (this.knowledgeSelectedId === sourceId) await this.selectKnowledgeSource(sourceId, { silent: true });
        } catch (error) {
            this.setNotice(`重新索引失敗：${error.message}`, 'error');
            this.knowledgePending = false;
        }
    }

    async removeKnowledgeSource(sourceId) {
        const source = this.knowledgeSources.find((row) => row.sourceId === sourceId);
        const label = source ? (source.sourcePath || source.name) : sourceId;
        const pick = await this.host.window.showWarningMessage(
            `確定要從知識庫移除「${label}」？文件、片段與索引都會刪除。`,
            { modal: true }, '移除', '取消'
        );
        if (pick !== '移除') return;
        try {
            await this.client.deleteKnowledgeSource(sourceId);
            if (this.knowledgeSelectedId === sourceId) {
                this.knowledgeSelectedId = null;
                this.knowledgeDetail = null;
            }
            this.knowledgeResults = this.knowledgeResults.filter((row) => row.sourceId !== sourceId);
            this.setNotice(`已移除 ${label}`, 'success');
            await this.refreshKnowledge();
        } catch (error) {
            this.setNotice(`移除失敗：${error.message}`, 'error');
        }
    }

    async promptKnowledgeImport() {
        if (!this._knowledgeWorkspaceId()) {
            this.setNotice('請先綁定 Workspace 才能匯入檔案', 'warning');
            return;
        }
        const filePath = await this.host.window.showInputBox({
            title: '匯入 Knowledge 來源',
            prompt: 'Workspace 相對路徑，例如 docs/guide.md 或 src/',
            ignoreFocusOut: true,
            validateInput: (value) => {
                if (!value || !value.trim()) return '請輸入路徑';
                if (value.length > 500 || value.includes('\u0000')) return '路徑無效';
                return null;
            }
        });
        if (!filePath) return;
        this.knowledgePending = true;
        this.pushState();
        try {
            const out = await this.client.importKnowledgeFile({
                workspaceId: this._knowledgeWorkspaceId(),
                path: filePath.trim()
            });
            if (out.skipped) {
                this.setNotice(
                    out.reason === 'duplicate' ? '此文件已存在（內容相同），未重複匯入' : '文件未變更，已略過',
                    'info'
                );
            } else {
                this.setNotice(`已匯入 ${out.source.name}（${out.chunkCount} 個片段）`, 'success');
            }
            await this.refreshKnowledge();
        } catch (error) {
            this.setNotice(`匯入失敗：${error.message}`, 'error');
            this.knowledgePending = false;
        }
    }

    async addKnowledgeNote({ title, content } = {}) {
        if (!title || !content) return;
        this.knowledgePending = true;
        this.pushState();
        try {
            const out = await this.client.importKnowledgeText({
                title,
                content,
                workspaceId: this._knowledgeWorkspaceId()
            });
            this.setNotice(
                out.skipped
                    ? (out.reason === 'duplicate' ? '相同內容的知識已存在' : '內容未變更')
                    : `已新增知識「${out.source.name}」`,
                out.skipped ? 'info' : 'success'
            );
            await this.refreshKnowledge();
        } catch (error) {
            this.setNotice(`新增知識失敗：${error.message}`, 'error');
            this.knowledgePending = false;
        }
    }

    async searchMemory(query) {
        try {
            const out = await this.client.searchMemory(query);
            const rows = Array.isArray(out.memories) ? out.memories
                : (Array.isArray(out.results) ? out.results : (Array.isArray(out.items) ? out.items : []));
            this.memories = rows;
            this.setNotice(rows.length ? `找到 ${rows.length} 筆記憶` : '沒有符合的記憶', rows.length ? 'success' : 'info');
        } catch (error) {
            this.setNotice(`搜尋 Memory 失敗：${error.message}`, 'error');
        }
    }

    async updateSettings(patch = {}) {
        const cfg = this._config();
        for (const key of ['coreUrl', 'taskLimit', 'refreshIntervalSeconds', 'autoBindRepository', 'fontSize']) {
            if (patch[key] !== undefined) {
                await cfg.update(key, patch[key], this.host.ConfigurationTarget.Global);
            }
        }
        if (patch.coreUrl !== undefined) {
            this.client = this._makeClient();
            if (this.cookie) this.client.setCookie(this.cookie);
        }
        this._startTimer();
        this.setNotice('設定已更新', 'success');
    }

    // ---- P7 sync / backup -------------------------------------------------
    async refreshSync() {
        this.syncPending = true;
        this.pushState();
        try {
            const [status, backups, conflicts] = await Promise.all([
                typeof this.client.syncStatus === 'function' ? this.client.syncStatus() : Promise.resolve(null),
                typeof this.client.listBackups === 'function' ? this.client.listBackups(10) : Promise.resolve({ backups: [] }),
                typeof this.client.listSyncConflicts === 'function' ? this.client.listSyncConflicts(20) : Promise.resolve({ conflicts: [] })
            ]);
            this.syncStatus = status || null;
            this.backupList = Array.isArray(backups.backups) ? backups.backups : [];
            this.syncConflicts = Array.isArray(conflicts.conflicts) ? conflicts.conflicts : [];
        } catch (error) {
            this.setNotice(`同步狀態讀取失敗：${error.message}`, 'error');
        } finally {
            this.syncPending = false;
            this.pushState();
        }
    }

    async runSync() {
        if (!this.syncStatus || !this.syncStatus.provider || !this.syncStatus.provider.configured) {
            this.setNotice('Neon 尚未設定（DATABASE_URL）；本機資料不受影響', 'info');
            return;
        }
        this.syncPending = true;
        this.pushState();
        try {
            const out = await this.client.runSync();
            const parts = [`同步 ${out.synced || 0} 筆`, `重複 ${out.duplicates || 0}`, `失敗 ${out.failed || 0}`];
            if (out.conflicts) parts.push(`衝突 ${out.conflicts}`);
            this.setNotice(parts.join(' · '), out.ok ? 'success' : 'info');
            await this.refreshSync();
        } catch (error) {
            this.setNotice(`同步失敗：${error.message}（本機資料未受影響）`, 'error');
        } finally {
            this.syncPending = false;
            this.pushState();
        }
    }

    async retryFailedSync() {
        try {
            const out = await this.client.retryFailedSync();
            this.setNotice(`已重新排入 ${out.requeued || 0} 筆失敗事件`, 'success');
            await this.refreshSync();
        } catch (error) {
            this.setNotice(`重試失敗：${error.message}`, 'error');
        }
    }

    async resolveSyncConflict(conflictId, resolution = 'local_wins') {
        try {
            const out = await this.client.resolveSyncConflict(conflictId, resolution);
            this.setNotice(out.conflict && out.conflict.status === 'resolved' ? '衝突已處理，將以本機版本重送' : '衝突已記錄', 'success');
            await this.refreshSync();
        } catch (error) {
            this.setNotice(`衝突處理失敗：${error.message}`, 'error');
        }
    }

    async createBackup() {
        this.syncPending = true;
        this.pushState();
        try {
            const out = await this.client.createBackup();
            const backup = out.backup || {};
            this.setNotice(`已建立備份 ${backup.name || ''}（${backup.integrity || 'verified'}）`, 'success');
            await this.refreshSync();
        } catch (error) {
            this.setNotice(`備份失敗：${error.message}`, 'error');
        } finally {
            this.syncPending = false;
            this.pushState();
        }
    }

    async verifyBackup(name) {
        try {
            const out = await this.client.verifyBackup(name);
            const verification = out.verification || {};
            this.setNotice(`備份驗證：${verification.integrity || 'unknown'} · FK ${verification.foreignKeyViolations || 0}`, 'success');
            await this.refreshSync();
        } catch (error) {
            this.setNotice(`備份驗證失敗：${error.message}`, 'error');
        }
    }

    async restoreBackup(name) {
        const pick = await this.host.window.showWarningMessage(
            `確定要還原備份 ${name}？目前的資料庫會先自動建立安全快照，還原後會驗證 Schema、Foreign Key 與資料筆數。`,
            { modal: true }, '還原', '取消'
        );
        if (pick !== '還原') return;
        try {
            const out = await this.client.restoreBackup(name);
            this.setNotice(`已還原 ${name}（完整性 ${out.verification ? out.verification.integrity : 'ok'}）`, 'success');
            await this.refresh({ silent: true });
        } catch (error) {
            this.setNotice(`還原失敗：${error.message}`, 'error');
        }
    }

    // ---- P8 MCP integrations ---------------------------------------------

    async refreshMcp() {
        if (!this.connected) return;
        this.mcpPending = true;
        this.pushState();
        try {
            const [status, servers, permissions] = await Promise.all([
                this._safe(this.client.mcpStatus(), null),
                this._safe(this.client.listMcpServers(), { servers: [] }),
                this._safe(this.client.listMcpPermissions(), { permissions: [] })
            ]);
            this.mcpStatus = status || null;
            this.mcpServers = Array.isArray(servers.servers) ? servers.servers : [];
            this.mcpPermissions = Array.isArray(permissions.permissions) ? permissions.permissions : [];
            if (this.mcpSelectedId) {
                const detail = await this._safe(this.client.getMcpServer(this.mcpSelectedId), null);
                this.mcpDetail = detail ? detail.server : null;
                const audit = await this._safe(this.client.mcpAudit(this.mcpSelectedId), { audit: [] });
                this.mcpAudit = Array.isArray(audit.audit) ? audit.audit : [];
            }
        } finally {
            this.mcpPending = false;
            this.pushState();
        }
    }

    async selectMcpServer(serverId) {
        this.mcpSelectedId = serverId;
        this.mcpDetail = null;
        await this.refreshMcp();
    }

    async analyzeMcp(serverId = null) {
        if (!this.connected) return;
        this.mcpPending = true;
        this.mcpPlan = null;
        this.mcpPlans = [];
        this.pushState();
        try {
            let out;
            if (serverId) {
                const workspaceId = this.workspace ? this.workspace.workspaceId : null;
                if (!workspaceId) {
                    this.setNotice('更新前請先綁定包含 manifest 的 Workspace。', 'warning');
                    return;
                }
                out = await this.client.mcpUpdatePlan(serverId, { workspaceId });
                this.mcpPlan = out.plan || null;
                this.mcpPlans = this.mcpPlan ? [this.mcpPlan] : [];
            } else {
                const workspaceId = this.workspace ? this.workspace.workspaceId : null;
                if (!workspaceId) {
                    this.setNotice('掃描前請先綁定 Workspace。', 'warning');
                    return;
                }
                out = await this.client.analyzeMcpWorkspace(workspaceId);
                const plans = Array.isArray(out.plans) ? out.plans : [];
                if (!plans.length) {
                    this.setNotice('Workspace 中沒有可用的 MCP manifest。', 'info');
                    return;
                }
                this.mcpPlans = plans;
                this.mcpPlan = plans[0] || null;
            }
            this.setNotice('已產生安裝計畫；請檢視命令、網路與警告後再核准。', 'info');
        } catch (error) {
            this.setNotice(`分析失敗：${error.message}`, 'error');
        } finally {
            this.mcpPending = false;
            this.pushState();
        }
    }

    async installMcp(planId, approvalHash) {
        const plan = this.mcpPlans.find((p) => p.planId === planId) || null;
        if (!plan) {
            this.setNotice('找不到要安裝的計畫，請重新掃描。', 'warning');
            return;
        }
        const server = plan.server || {};
        const warnings = (plan.warnings || []).map((w) => w.message || w.code).slice(0, 6).join('\n');
        const command = server.command ? `\n命令：${[server.command, ...(server.args || [])].join(' ')}` : '';
        const pick = await this.host.window.showWarningMessage(
            `安裝並啟動「${server.name || plan.planId}」？外部程式會以目前使用者權限執行。${command}${warnings ? `\n警告：${warnings}` : ''}`,
            { modal: true }, '核准並安裝', '取消'
        );
        if (pick !== '核准並安裝') return;
        this.mcpPending = true;
        this.pushState();
        try {
            const out = await this.client.installMcpPlan(planId, approvalHash, true);
            this.mcpPlan = null;
            this.mcpPlans = [];
            this.mcpSelectedId = out.server ? out.server.serverId : null;
            if (Array.isArray(out.requiresCredentials) && out.requiresCredentials.length) {
                this.setNotice(`已安裝，但啟動需要憑證：${out.requiresCredentials.join('、')}`, 'warning');
            } else {
                this.setNotice(`已安裝 ${out.server ? out.server.name : planId}`, 'success');
            }
            await this.refreshMcp();
        } catch (error) {
            this.setNotice(`安裝失敗：${error.message}`, 'error');
        } finally {
            this.mcpPending = false;
            this.pushState();
        }
    }

    async updateMcp(planId, approvalHash) {
        const plan = this.mcpPlans.find((p) => p.planId === planId) || null;
        if (!plan) {
            this.setNotice('找不到更新計畫，請重新檢查。', 'warning');
            return;
        }
        const pick = await this.host.window.showWarningMessage(
            `以候選版本啟動並更新「${(plan.server && plan.server.name) || planId}」？失敗時會保留舊版。`,
            { modal: true }, '核准並更新', '取消'
        );
        if (pick !== '核准並更新') return;
        this.mcpPending = true;
        this.pushState();
        try {
            const out = await this.client.mcpUpdate(planId, approvalHash);
            this.mcpPlan = null;
            this.mcpPlans = [];
            this.setNotice(`已更新至版本 ${out.server ? out.server.version : ''}`, 'success');
            await this.refreshMcp();
        } catch (error) {
            this.setNotice(`更新失敗，已保留舊版：${error.message}`, 'error');
        } finally {
            this.mcpPending = false;
            this.pushState();
        }
    }

    async mcpAction(serverId, action, { version = null } = {}) {
        if (action === 'uninstall') {
            const pick = await this.host.window.showWarningMessage(
                '移除 MCP server？會停止它並刪除憑證與工具授權；稽核紀錄保留。',
                { modal: true }, '移除', '取消'
            );
            if (pick !== '移除') return;
        }
        if (action === 'rollback') {
            const pick = await this.host.window.showWarningMessage(
                `回復到版本 ${version || '上一個'}？目前版本會停止並由舊版重新啟動。`,
                { modal: true }, '回復', '取消'
            );
            if (pick !== '回復') return;
        }
        this.mcpPending = true;
        this.pushState();
        try {
            if (action === 'uninstall') {
                await this.client.deleteMcpServer(serverId, 'UNINSTALL');
                this.mcpSelectedId = null;
                this.mcpDetail = null;
                this.setNotice('已移除 MCP server', 'success');
            } else {
                const body = action === 'rollback' ? { version, approve: true } : {};
                const out = await this.client.mcpAction(serverId, action, body);
                if (action === 'health') {
                    const health = out.health || {};
                    this.setNotice(`健康檢查：${health.status || 'unknown'}（${health.latencyMs || 0}ms）`, health.status === 'healthy' ? 'success' : 'warning');
                } else {
                    this.setNotice(`MCP ${action} 完成`, 'success');
                }
            }
            await this.refreshMcp();
        } catch (error) {
            const missing = error && error.body && Array.isArray(error.body.details) ? error.body.details.join('、') : '';
            this.setNotice(`操作失敗：${error.message}${missing ? `（缺少憑證：${missing}）` : ''}`, 'error');
        } finally {
            this.mcpPending = false;
            this.pushState();
        }
    }

    async addMcpCredential(serverId) {
        const detail = this.mcpDetail && this.mcpDetail.serverId === serverId ? this.mcpDetail : null;
        const descriptors = detail && detail.config && Array.isArray(detail.config.credentials)
            ? detail.config.credentials : [];
        let key = descriptors.length === 1 ? descriptors[0].key : null;
        if (!key) {
            const picked = await this.host.window.showQuickPick(
                descriptors.length
                    ? descriptors.map((c) => ({ label: c.key, description: c.kind || '', key: c.key }))
                    : [{ label: 'API_KEY', key: 'API_KEY' }, { label: 'OAUTH', key: 'OAUTH' }],
                { title: '選擇憑證名稱' }
            );
            if (!picked) return;
            key = picked.key || picked.label;
        }
        const value = await this.host.window.showInputBox({
            title: `設定 ${key}`, prompt: '值只送到本機 Core，加密儲存，不會回傳到 Extension。',
            password: true, ignoreFocusOut: true
        });
        if (!value) return;
        try {
            await this.client.addMcpCredential(serverId, { key, kind: key === 'OAUTH' ? 'oauth2' : 'api_key', value });
            this.setNotice(`已儲存憑證 ${key}`, 'success');
            await this.refreshMcp();
        } catch (error) {
            this.setNotice(`憑證儲存失敗：${error.message}`, 'error');
        }
    }

    async removeMcpCredential(serverId, credentialId) {
        const pick = await this.host.window.showWarningMessage('刪除這個憑證？', { modal: true }, '刪除', '取消');
        if (pick !== '刪除') return;
        try {
            await this.client.deleteMcpCredential(serverId, credentialId);
            this.setNotice('已刪除憑證', 'success');
            await this.refreshMcp();
        } catch (error) {
            this.setNotice(`刪除失敗：${error.message}`, 'error');
        }
    }

    async grantMcpPermission(serverId, workerId = null, toolName = null) {
        const detail = this.mcpDetail && this.mcpDetail.serverId === serverId ? this.mcpDetail : null;
        const tools = detail && Array.isArray(detail.tools) ? detail.tools : [];
        if (!workerId) {
            const picked = await this.host.window.showQuickPick(
                this.workers.map((w) => ({ label: w.name || w.workerId, description: w.workerId, workerId: w.workerId })),
                { title: '授權給哪個 Worker？' }
            );
            if (!picked) return;
            workerId = picked.workerId;
        }
        if (!toolName) {
            const picked = await this.host.window.showQuickPick(
                tools.map((t) => ({ label: t.name, description: `${t.riskLevel || 'read'} · ${t.exposedName || ''}`, toolName: t.name })),
                { title: '授權哪個工具？' }
            );
            if (!picked) return;
            toolName = picked.toolName;
        }
        try {
            const tool = tools.find((t) => t.name === toolName);
            await this.client.grantMcpPermission({
                workerId, serverId, toolName,
                maxRisk: tool && tool.riskLevel === 'high' ? 'high' : (tool && tool.riskLevel === 'write' ? 'write' : 'read')
            });
            this.setNotice(`已授權 ${workerId} 使用 ${toolName}`, 'success');
            await this.refreshMcp();
        } catch (error) {
            this.setNotice(`授權失敗：${error.message}`, 'error');
        }
    }

    async revokeMcpPermission(permissionId) {
        try {
            await this.client.revokeMcpPermission(permissionId);
            this.setNotice('已撤銷授權', 'success');
            await this.refreshMcp();
        } catch (error) {
            this.setNotice(`撤銷失敗：${error.message}`, 'error');
        }
    }

    async askMcpAssistant(text) {
        const value = String(text || '').trim();
        if (!value) return;
        try {
            this.mcpAssistant = await this.client.mcpAssistant(value);
            this.setNotice(this.mcpAssistant.message || '已分析整合需求', 'info');
        } catch (error) {
            this.setNotice(`整合助理失敗：${error.message}`, 'error');
        }
    }

    async startMcpOauth(serverId) {
        try {
            const out = await this.client.mcpOauthStart(serverId);
            this.setNotice('已建立 OAuth 授權連結，請在瀏覽器完成授權。', 'info');
            if (this.host.env && typeof this.host.env.openExternal === 'function' && this.host.Uri) {
                await this.host.env.openExternal(this.host.Uri.parse(out.authorizationUrl));
            }
        } catch (error) {
            this.setNotice(`OAuth 無法開始：${error.message}`, 'error');
        }
    }

    async handleMessage(message) {
        switch (message.type) {
            case 'ready':
            case 'refresh':
                await this.refresh({ silent: false });
                return;
            case 'connect': {
                try {
                    await this.connect(message);
                } catch (error) {
                    this.host.window.showErrorMessage(`登入失敗：${error.message}`);
                }
                return;
            }
            case 'logout':
                await this.logout();
                return;
            case 'setCoreUrl':
                await this._config().update('coreUrl', message.coreUrl, this.host.ConfigurationTarget.Global);
                this.client = this._makeClient();
                if (this.cookie) this.client.setCookie(this.cookie);
                this.setNotice('Core URL 已更新', 'success');
                return;
            case 'chat/send':
                await this.sendChat(message.text);
                return;
            case 'chat/new':
                this.newChat();
                return;
            case 'chat/select':
                await this.selectConversation(message.conversationId);
                return;
            case 'chat/worker':
                this.selectWorker({ mode: message.mode, workerId: message.workerId });
                return;
            case 'task/select':
                await this.selectTask(message.taskId);
                return;
            case 'task/filter':
                this.taskFilter = message.filter;
                this.pushState();
                return;
            case 'task/search':
                this.setTaskQuery(message.query);
                return;
            case 'task/action':
                await this.taskAction(message.taskId, message.action);
                return;
            case 'proposal/decide':
                await this.decideProposal(message.proposalId, message.decision);
                return;
            case 'proposal/diff':
                await this.openProposalDiff(message.proposalId);
                return;
            case 'diff/open':
                await this.openTaskDiff(message.taskId, message.path);
                return;
            case 'artifact/open':
                await this.openArtifact(message.taskId, message.artifactId);
                return;
            case 'workspace/switch':
                await this.switchWorkspace(message.workspaceId);
                return;
            case 'workspace/bind':
                await this.autoBind({ force: true });
                return;
            case 'checkpoint/action':
                await this.checkpointAction(message.checkpointId, message.action);
                return;
            case 'memory/search':
                await this.searchMemory(message.query);
                return;
            case 'knowledge/refresh':
                await this.refreshKnowledge();
                return;
            case 'knowledge/search':
                await this.searchKnowledge(message.query);
                return;
            case 'knowledge/select':
                await this.selectKnowledgeSource(message.sourceId);
                return;
            case 'knowledge/reindex':
                await this.reindexKnowledgeSource(message.sourceId);
                return;
            case 'knowledge/remove':
                await this.removeKnowledgeSource(message.sourceId);
                return;
            case 'knowledge/importPath':
                await this.promptKnowledgeImport();
                return;
            case 'knowledge/addNote':
                await this.addKnowledgeNote({ title: message.title, content: message.content });
                return;
            case 'sync/refresh':
                await this.refreshSync();
                return;
            case 'sync/run':
                await this.runSync();
                return;
            case 'sync/retry':
                await this.retryFailedSync();
                return;
            case 'sync/resolve':
                await this.resolveSyncConflict(message.conflictId, message.resolution);
                return;
            case 'backup/create':
                await this.createBackup();
                return;
            case 'backup/verify':
                await this.verifyBackup(message.name);
                return;
            case 'backup/restore':
                await this.restoreBackup(message.name);
                return;
            case 'mcp/refresh':
                await this.refreshMcp();
                return;
            case 'mcp/select':
                await this.selectMcpServer(message.serverId);
                return;
            case 'mcp/analyze':
                await this.analyzeMcp(message.serverId || null);
                return;
            case 'mcp/install':
                await this.installMcp(message.planId, message.approvalHash);
                return;
            case 'mcp/updateInstall':
                await this.updateMcp(message.planId, message.approvalHash);
                return;
            case 'mcp/action':
                await this.mcpAction(message.serverId, message.action, { version: message.version });
                return;
            case 'mcp/credential':
                await this.addMcpCredential(message.serverId);
                return;
            case 'mcp/oauth':
                await this.startMcpOauth(message.serverId);
                return;
            case 'mcp/permission':
                await this.grantMcpPermission(message.serverId, message.workerId, message.toolName);
                return;
            case 'mcp/assistant':
                await this.askMcpAssistant(message.text);
                return;
            case 'mcp/update':
                await this.analyzeMcp(message.serverId);
                return;
            case 'mcp/credential-remove':
                await this.removeMcpCredential(message.serverId, message.credentialId);
                return;
            case 'mcp/permission-revoke':
                await this.revokeMcpPermission(message.permissionId);
                return;
            case 'voice/refresh':
                await this.refreshP9({ silent: false });
                return;
            case 'voice/transcribe':
                await this.transcribeVoice(message);
                return;
            case 'voice/config':
                await this.saveVoiceConfig(message);
                return;
            case 'voice/credential':
                await this.promptVoiceCredential();
                return;
            case 'permission/decide':
                await this.decidePermission(message);
                return;
            case 'worker/probe':
                await this.probeWorker(message.workerId);
                return;
            case 'worker/refresh':
                await this.refreshP9({ silent: false });
                return;
            case 'computer/refresh':
                await this.refreshComputer({ silent: false });
                return;
            case 'computer/select':
                await this.selectComputerSession(message.sessionId);
                return;
            case 'computer/control':
                await this.controlComputerSession(message.sessionId, message.action);
                return;
            case 'computer/decide':
                await this.decideComputerAction(message);
                return;
            case 'computer/killswitch':
                await this.setComputerKillSwitch(message.engaged, message.reason);
                return;
            case 'computer/artifact':
                await this.openComputerArtifact(message.artifactId);
                return;
            case 'usage/refresh':
                await this.refreshUsageProvider(message.providerId || null);
                return;
            case 'usage/provider':
                await this.setUsageProviderEnabled(message.providerId, message.enabled);
                return;
            case 'settings/update':
                await this.updateSettings(message.patch);
                return;
            default:
                return;
        }
    }
}

function languageOf(filePath) {
    const ext = String(filePath || '').toLowerCase().split('.').pop();
    return {
        js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript',
        json: 'json', md: 'markdown', css: 'css', html: 'html', yml: 'yaml', yaml: 'yaml', py: 'python'
    }[ext] || 'plaintext';
}

module.exports = { CometController, languageOf, SECRET_COOKIE, STATE_WORKSPACE, STATE_SOURCE };
