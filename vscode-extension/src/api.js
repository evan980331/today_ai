// Project Comet Core HTTP client for the VS Code extension.
//
// The extension only talks to the formal Core HTTP API with the user's own
// session cookie. It never opens SQLite, never runs git/npm and never executes
// a Worker locally.
class ApiError extends Error {
    constructor(message, { status = 0, code = null, body = null } = {}) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.code = code;
        this.body = body;
    }
}

function joinUrl(baseUrl, path) {
    const base = String(baseUrl || '').replace(/\/+$/, '');
    const suffix = String(path || '').startsWith('/') ? path : `/${path}`;
    return `${base}${suffix}`;
}

function parseSetCookie(response) {
    // Node 18+/undici exposes getSetCookie(); VS Code's fetch does too.
    if (typeof response.headers.getSetCookie === 'function') {
        const all = response.headers.getSetCookie();
        if (all && all.length) return all[0].split(';')[0];
    }
    const raw = response.headers.get('set-cookie');
    return raw ? String(raw).split(';')[0] : null;
}

async function readBody(response) {
    const text = await response.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return { raw: text.slice(0, 2000) }; }
}

class CoreClient {
    constructor({ baseUrl = 'http://127.0.0.1:3000', fetchImpl = null, cookie = null, timeoutMs = 15000 } = {}) {
        this.baseUrl = baseUrl;
        this.fetchImpl = fetchImpl || globalThis.fetch;
        this.cookie = cookie;
        this.timeoutMs = timeoutMs;
    }

    setBaseUrl(baseUrl) { this.baseUrl = baseUrl; }
    setCookie(cookie) { this.cookie = cookie || null; }

    async request(path, { method = 'GET', body = undefined, timeoutMs = this.timeoutMs } = {}) {
        if (typeof this.fetchImpl !== 'function') throw new ApiError('No fetch implementation available', { code: 'NO_FETCH' });
        const headers = { accept: 'application/json' };
        if (this.cookie) headers.cookie = this.cookie;
        if (body !== undefined) headers['content-type'] = 'application/json';
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), Math.max(1000, timeoutMs)) : null;
        let response;
        try {
            response = await this.fetchImpl(joinUrl(this.baseUrl, path), {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: controller ? controller.signal : undefined
            });
        } catch (error) {
            const aborted = error && (error.name === 'AbortError' || (controller && controller.signal.aborted));
            throw new ApiError(aborted ? 'Core request timed out' : `Cannot reach Project Comet Core (${(error && error.message) || 'network error'})`, {
                code: aborted ? 'TIMEOUT' : 'NETWORK'
            });
        } finally {
            if (timer) clearTimeout(timer);
        }
        const payload = await readBody(response);
        if (!response.ok) {
            const message = (payload && (payload.error || payload.message)) || `Core request failed (${response.status})`;
            throw new ApiError(message, { status: response.status, code: payload && payload.code, body: payload });
        }
        return payload;
    }

    async login(username, password) {
        const res = await this.request('/api/auth/login', {
            method: 'POST',
            body: { username, password }
        });
        return { result: res };
    }

    /** Login and capture the session cookie returned by Core. */
    async loginWithCookie(username, password) {
        const res = await this.fetchImpl(joinUrl(this.baseUrl, '/api/auth/login'), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ username, password })
        });
        const payload = await readBody(res);
        if (!res.ok) {
            throw new ApiError((payload && payload.error) || `Login failed (${res.status})`, {
                status: res.status, body: payload
            });
        }
        const cookie = parseSetCookie(res);
        if (!cookie) throw new ApiError('Login succeeded but Core returned no session cookie', { code: 'NO_COOKIE' });
        this.cookie = cookie;
        return { cookie, username: (payload && payload.username) || username };
    }

    me() { return this.request('/api/auth/me'); }
    health() { return this.request('/api/health'); }
    listTasks(limit = 20) { return this.request(`/api/tasks?limit=${encodeURIComponent(limit)}`); }
    /** P5.18 Tasks list read model: Task + dispatch/queue/run/checkpoint. */
    tasksOverview(limit = 20) {
        return this.request(`/api/tasks/overview?limit=${encodeURIComponent(limit)}`);
    }
    getTask(taskId) { return this.request(`/api/tasks/${encodeURIComponent(taskId)}`); }
    getSnapshot(taskId) { return this.request(`/api/tasks/${encodeURIComponent(taskId)}/snapshot`); }
    createTask({ title, goal, workspaceId, priority = 'normal', conversationId = 'conversation-comet-ide' }) {
        return this.request('/api/tasks', { method: 'POST', body: { title, goal, workspaceId, priority, conversationId } });
    }
    pauseTask(taskId) { return this.request(`/api/tasks/${encodeURIComponent(taskId)}/pause`, { method: 'POST', body: {} }); }
    resumeTask(taskId) { return this.request(`/api/tasks/${encodeURIComponent(taskId)}/resume`, { method: 'POST', body: {} }); }
    cancelTask(taskId) { return this.request(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST', body: {} }); }
    resolveWorkspace(repositoryPath, name = null) {
        return this.request('/api/workspaces/resolve', {
            method: 'POST', body: { repositoryPath, ...(name ? { name } : {}) }
        });
    }
    taskFileDiff(taskId, filePath) {
        return this.request(`/api/tasks/${encodeURIComponent(taskId)}/diff/file?path=${encodeURIComponent(filePath)}`);
    }
    artifactContent(taskId, artifactId) {
        return this.request(`/api/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}/content`);
    }
    listProposals(status = 'pending') {
        return this.request(`/api/change-proposals?status=${encodeURIComponent(status)}`);
    }
    chat({ message, conversationId = null, taskId = null, workspaceId = null, workerMode = 'auto', workerId = null }) {
        return this.request('/api/stella/chat', {
            method: 'POST',
            body: {
                message,
                ...(conversationId ? { conversationId } : {}),
                ...(taskId ? { taskId } : {}),
                ...(workspaceId ? { workspaceId } : {}),
                workerMode: workerMode === 'manual' ? 'manual' : 'auto',
                ...(workerMode === 'manual' && workerId ? { workerId } : {})
            }
        });
    }
    listConversations(limit = 30) { return this.request(`/api/stella/conversations?limit=${encodeURIComponent(limit)}`); }
    conversationMessages(conversationId, limit = 100) {
        return this.request(`/api/stella/conversations/${encodeURIComponent(conversationId)}/messages?limit=${encodeURIComponent(limit)}`);
    }
    getCheckpoint(checkpointId) { return this.request(`/api/checkpoints/${encodeURIComponent(checkpointId)}`); }
    resumeCheckpoint(checkpointId, body = {}) {
        return this.request(`/api/checkpoints/${encodeURIComponent(checkpointId)}/resume`, { method: 'POST', body });
    }
    cancelCheckpoint(checkpointId) {
        return this.request(`/api/checkpoints/${encodeURIComponent(checkpointId)}/cancel`, { method: 'POST', body: {} });
    }
    dispatchTask(taskId, wait = false) {
        return this.request(`/api/tasks/${encodeURIComponent(taskId)}/dispatch`, { method: 'POST', body: { wait } });
    }
    listWorkspaces() { return this.request('/api/workspaces'); }
    workspaceRepo(workspaceId) { return this.request(`/api/workspaces/${encodeURIComponent(workspaceId)}/repo`); }
    prepareCodingTask(taskId) { return this.request(`/api/tasks/${encodeURIComponent(taskId)}/coding/prepare`, { method: 'POST', body: {} }); }
    submitChanges(taskId, changes) {
        return this.request(`/api/tasks/${encodeURIComponent(taskId)}/coding/changes`, { method: 'POST', body: { changes } });
    }
    runCodingTests(taskId, testTarget = null) {
        return this.request(`/api/tasks/${encodeURIComponent(taskId)}/coding/tests`, { method: 'POST', body: testTarget ? { testTarget } : {} });
    }
    finalizeCodingTask(taskId) { return this.request(`/api/tasks/${encodeURIComponent(taskId)}/coding/finalize`, { method: 'POST', body: {} }); }
    taskDiff(taskId) { return this.request(`/api/tasks/${encodeURIComponent(taskId)}/diff`); }
    taskArtifacts(taskId) { return this.request(`/api/tasks/${encodeURIComponent(taskId)}/artifacts`); }
    listHandoffs(taskId) { return this.request(`/api/handoffs?taskId=${encodeURIComponent(taskId)}`); }
    listCheckpoints() { return this.request('/api/checkpoints?limit=50'); }
    getProposal(proposalId) { return this.request(`/api/change-proposals/${encodeURIComponent(proposalId)}`); }
    getProposalForReview(proposalId) { return this.getProposal(proposalId); }
    approveProposal(proposalId) {
        return this.request(`/api/change-proposals/${encodeURIComponent(proposalId)}/apply`, { method: 'POST', body: {} });
    }
    rejectProposal(proposalId) {
        return this.request(`/api/change-proposals/${encodeURIComponent(proposalId)}/reject`, { method: 'POST', body: {} });
    }
    listWorkers() { return this.request('/api/orchestrator/workers'); }
    listMemory(limit = 30) { return this.request(`/api/memories?limit=${encodeURIComponent(limit)}`); }
    searchMemory(query) { return this.request('/api/memories/retrieve', { method: 'POST', body: { query, limit: 20 } }); }

    // ---- P6 Knowledge Base ----
    knowledgeStatus(projectId = null) {
        const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
        return this.request(`/api/knowledge/status${q}`);
    }
    listKnowledgeSources({ workspaceId = null, projectId = null, status = null, limit = 50 } = {}) {
        const params = new URLSearchParams();
        if (workspaceId) params.set('workspaceId', workspaceId);
        if (projectId) params.set('projectId', projectId);
        if (status) params.set('status', status);
        params.set('limit', String(limit));
        return this.request(`/api/knowledge/sources?${params.toString()}`);
    }
    importKnowledgeFile({ workspaceId, path, projectId = null, force = false }) {
        return this.request('/api/knowledge/sources', {
            method: 'POST',
            body: {
                workspaceId,
                path,
                ...(projectId ? { projectId } : {}),
                ...(force ? { force: true } : {})
            }
        });
    }
    importKnowledgeText({ title, content, workspaceId = null, projectId = null, docType = null }) {
        return this.request('/api/knowledge/sources/text', {
            method: 'POST',
            body: {
                title,
                content,
                ...(workspaceId ? { workspaceId } : {}),
                ...(projectId ? { projectId } : {}),
                ...(docType ? { docType } : {})
            }
        });
    }
    getKnowledgeSource(sourceId) {
        return this.request(`/api/knowledge/sources/${encodeURIComponent(sourceId)}`);
    }
    knowledgeChunks(documentId, limit = 200) {
        return this.request(`/api/knowledge/documents/${encodeURIComponent(documentId)}/chunks?limit=${encodeURIComponent(limit)}`);
    }
    searchKnowledge({ query, workspaceId = null, projectId = null, sourceIds = null, limit = 20, mode = 'auto' } = {}) {
        return this.request('/api/knowledge/search', {
            method: 'POST',
            body: {
                query,
                ...(workspaceId ? { workspaceId } : {}),
                ...(projectId ? { projectId } : {}),
                ...(Array.isArray(sourceIds) && sourceIds.length ? { sourceIds } : {}),
                limit,
                mode
            }
        });
    }
    reindexKnowledgeSource(sourceId) {
        return this.request(`/api/knowledge/sources/${encodeURIComponent(sourceId)}/reindex`, {
            method: 'POST', body: {}
        });
    }
    deleteKnowledgeSource(sourceId) {
        return this.request(`/api/knowledge/sources/${encodeURIComponent(sourceId)}`, { method: 'DELETE' });
    }

    // ---- P8 MCP integrations ----
    mcpStatus() { return this.request('/api/mcp/status'); }
    listMcpServers() { return this.request('/api/mcp/servers'); }
    getMcpServer(serverId) { return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}`); }
    discoverMcp() { return this.request('/api/mcp/discover', { method: 'POST', body: {} }); }
    analyzeMcp(manifest) {
        return this.request('/api/mcp/analyze', { method: 'POST', body: { manifest } });
    }
    analyzeMcpWorkspace(workspaceId) {
        return this.request('/api/mcp/analyze', {
            method: 'POST', body: { workspaceId, scope: { scopeType: 'workspace', workspaceId } }
        });
    }
    installMcpPlan(planId, approvalHash, start = false) {
        return this.request(`/api/mcp/plans/${encodeURIComponent(planId)}/install`, {
            method: 'POST', body: { approve: true, approvalHash, start }
        });
    }
    mcpAction(serverId, action, body = {}) {
        return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}/${action}`, {
            method: 'POST', body
        });
    }
    mcpUpdatePlan(serverId, { manifest = null, workspaceId = null } = {}) {
        return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}/update/analyze`, {
            method: 'POST', body: { ...(manifest ? { manifest } : {}), ...(workspaceId ? { workspaceId } : {}) }
        });
    }
    mcpUpdate(planId, approvalHash) {
        return this.request(`/api/mcp/plans/${encodeURIComponent(planId)}/update`, {
            method: 'POST', body: { approve: true, approvalHash }
        });
    }
    deleteMcpServer(serverId, confirm = 'UNINSTALL') {
        return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}`, {
            method: 'DELETE', body: { confirm }
        });
    }
    listMcpTools(serverId) { return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}/tools`); }
    callMcpTool(toolId, body) {
        return this.request(`/api/mcp/tools/${encodeURIComponent(toolId)}/call`, { method: 'POST', body });
    }
    listMcpCredentials(serverId) { return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}/credentials`); }
    addMcpCredential(serverId, credential) {
        return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}/credentials`, {
            method: 'POST', body: credential
        });
    }
    rotateMcpCredential(serverId, credentialId, value) {
        return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}/credentials/${encodeURIComponent(credentialId)}/rotate`, {
            method: 'POST', body: { value }
        });
    }
    deleteMcpCredential(serverId, credentialId) {
        return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}/credentials/${encodeURIComponent(credentialId)}`, { method: 'DELETE' });
    }
    listMcpPermissions() { return this.request('/api/mcp/permissions'); }
    grantMcpPermission(body) { return this.request('/api/mcp/permissions', { method: 'POST', body }); }
    revokeMcpPermission(permissionId) {
        return this.request(`/api/mcp/permissions/${encodeURIComponent(permissionId)}`, { method: 'DELETE' });
    }
    mcpAudit(serverId = null) {
        const suffix = serverId ? `?serverId=${encodeURIComponent(serverId)}` : '';
        return this.request(`/api/mcp/audit${suffix}`);
    }
    mcpAssistant(text) {
        return this.request('/api/mcp/assistant', { method: 'POST', body: { text } });
    }
    mcpOauthStart(serverId, credentialKey = 'OAUTH') {
        return this.request(`/api/mcp/servers/${encodeURIComponent(serverId)}/oauth/start`, {
            method: 'POST', body: { credentialKey }
        });
    }

    // ---- P9 voice / drivers / events ----
    voiceStatus() { return this.request('/api/voice/status'); }
    saveVoiceConfig(body) { return this.request('/api/voice/config', { method: 'PUT', body }); }
    saveVoiceCredential(apiKey) {
        return this.request('/api/voice/credential', { method: 'PUT', body: { provider: 'typeless', apiKey } });
    }
    deleteVoiceCredential() { return this.request('/api/voice/credential?provider=typeless', { method: 'DELETE' }); }
    async transcribeVoice(audio, { mimeType = 'audio/webm', language = null, mode = 'dictate', source = 'vscode' } = {}) {
        if (typeof this.fetchImpl !== 'function') throw new ApiError('No fetch implementation available', { code: 'NO_FETCH' });
        const headers = { accept: 'application/json', 'content-type': mimeType, 'x-comet-source': source };
        if (this.cookie) headers.cookie = this.cookie;
        if (language) headers['x-comet-language'] = String(language).slice(0, 16);
        if (mode) headers['x-comet-mode'] = String(mode).slice(0, 16);
        const res = await this.fetchImpl(joinUrl(this.baseUrl, '/api/voice/transcribe'), { method: 'POST', headers, body: audio });
        const payload = await readBody(res);
        if (!res.ok) throw new ApiError((payload && payload.error) || 'Voice transcription failed', { status: res.status, code: payload && payload.code, body: payload });
        return payload;
    }
    listDrivers() { return this.request('/api/orchestrator/drivers'); }
    probeWorker(workerId) { return this.request(`/api/orchestrator/workers/${encodeURIComponent(workerId)}/probe`, { method: 'POST', body: {} }); }
    workerHealth(workerId) { return this.request(`/api/orchestrator/workers/${encodeURIComponent(workerId)}/health`); }
    listPermissionRequests(status = 'pending') { return this.request(`/api/orchestrator/permissions?status=${encodeURIComponent(status)}`); }
    approvePermission(requestId, remember = false) {
        return this.request(`/api/orchestrator/permissions/${encodeURIComponent(requestId)}/approve`, { method: 'POST', body: { remember } });
    }
    denyPermission(requestId) {
        return this.request(`/api/orchestrator/permissions/${encodeURIComponent(requestId)}/deny`, { method: 'POST', body: {} });
    }
    taskEvents(taskId, since = 0) {
        return this.request(`/api/orchestrator/tasks/${encodeURIComponent(taskId)}/events?since=${encodeURIComponent(since)}`);
    }

    // ---- P10 computer use ----
    computerDrivers() { return this.request('/api/computer/drivers'); }
    listComputerSessions(status = null) {
        const q = status ? `?status=${encodeURIComponent(status)}` : '';
        return this.request(`/api/computer/sessions${q}`);
    }
    createComputerSession(body) { return this.request('/api/computer/sessions', { method: 'POST', body }); }
    getComputerSession(sessionId) {
        return this.request(`/api/computer/sessions/${encodeURIComponent(sessionId)}`);
    }
    computerSessionActions(sessionId) {
        return this.request(`/api/computer/sessions/${encodeURIComponent(sessionId)}/actions`);
    }
    computerSessionControl(sessionId, action) {
        const allowed = ['start', 'pause', 'resume', 'cancel', 'recover'];
        if (!allowed.includes(action)) throw new ApiError('Unsupported computer session action', { code: 'COMPUTER_ACTION_UNSUPPORTED' });
        return this.request(`/api/computer/sessions/${encodeURIComponent(sessionId)}/${action}`, { method: 'POST', body: {} });
    }
    approveComputerAction(actionId) {
        return this.request(`/api/computer/actions/${encodeURIComponent(actionId)}/approve`, { method: 'POST', body: {} });
    }
    denyComputerAction(actionId, reason = null) {
        return this.request(`/api/computer/actions/${encodeURIComponent(actionId)}/deny`, { method: 'POST', body: reason ? { reason } : {} });
    }
    computerArtifact(artifactId, content = false) {
        return this.request(`/api/computer/artifacts/${encodeURIComponent(artifactId)}${content ? '?content=1' : ''}`);
    }
    computerKillSwitch() { return this.request('/api/computer/kill-switch'); }
    setComputerKillSwitch(engaged, reason = null) {
        return this.request('/api/computer/kill-switch', { method: 'POST', body: { engaged, ...(reason ? { reason } : {}) } });
    }

    // ---- P11 cloud app usage (read-only) ----
    usageOverview() { return this.request('/api/usage/overview'); }
    usageProviders() { return this.request('/api/usage/providers'); }
    usageHistory(days = 7, providerId = null) {
        const params = new URLSearchParams({ days: String(days) });
        if (providerId) params.set('provider', providerId);
        return this.request(`/api/usage/history?${params.toString()}`);
    }
    usageModels() { return this.request('/api/usage/models'); }
    usageHealth() { return this.request('/api/usage/health'); }
    refreshUsageProvider(providerId) {
        return this.request(`/api/usage/providers/${encodeURIComponent(providerId)}/refresh`, { method: 'POST', body: {} });
    }
    setUsageProvider(providerId, { enabled, config = null } = {}) {
        return this.request(`/api/usage/providers/${encodeURIComponent(providerId)}`, {
            method: 'PATCH',
            body: { enabled: enabled !== false, ...(config ? { config } : {}) }
        });
    }

    // ---- P7 Neon sync / backup ----
    syncStatus() { return this.request('/api/sync/status'); }
    runSync(limit = 25) { return this.request('/api/sync/run', { method: 'POST', body: { limit } }); }
    listSyncRuns(limit = 20) { return this.request(`/api/sync/runs?limit=${encodeURIComponent(limit)}`); }
    listSyncConflicts(limit = 50) { return this.request(`/api/sync/conflicts?limit=${encodeURIComponent(limit)}`); }
    resolveSyncConflict(conflictId, resolution = 'local_wins') {
        return this.request(`/api/sync/conflicts/${encodeURIComponent(conflictId)}/resolve`, {
            method: 'POST', body: { resolution }
        });
    }
    retryFailedSync() { return this.request('/api/sync/retry-failed', { method: 'POST', body: {} }); }
    listBackups(limit = 20) { return this.request(`/api/sync/backups?limit=${encodeURIComponent(limit)}`); }
    createBackup() { return this.request('/api/sync/backups', { method: 'POST', body: {} }); }
    verifyBackup(name) {
        return this.request(`/api/sync/backups/${encodeURIComponent(name)}/verify`, { method: 'POST', body: {} });
    }
    restoreBackup(name) {
        return this.request(`/api/sync/backups/${encodeURIComponent(name)}/restore`, {
            method: 'POST', body: { confirm: 'RESTORE' }
        });
    }
}

module.exports = { CoreClient, ApiError, joinUrl, parseSetCookie };
