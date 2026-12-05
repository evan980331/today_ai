// Webview → extension message validation.
//
// The webview is untrusted input. Every message must be on the explicit
// allowlist and every field is bounded before it reaches the Core client.
const ID_RE = /^(task_[0-9a-f]{24}|prop_[0-9a-f]{32}|ws_[0-9a-f]{16}|stella_[0-9a-f]{16}|checkpoint_[0-9a-f]{24}|art_[0-9a-f]{24})$/;
const TASK_ID_RE = /^task_[0-9a-f]{24}$/;
const PROPOSAL_ID_RE = /^prop_[0-9a-f]{32}$/;
const WORKSPACE_ID_RE = /^ws_[0-9a-f]{16}$/;
const CHECKPOINT_ID_RE = /^checkpoint_[0-9a-f]{24}$/;
const WORKER_ID_RE = /^worker_[0-9a-f]{24}$/;
const KNOWLEDGE_SOURCE_ID_RE = /^kbs_[0-9a-f]{24}$/;
const SYNC_CONFLICT_ID_RE = /^sync_conflict_[0-9a-f]{24}$/;
const BACKUP_NAME_RE = /^todayai-backup-[A-Za-z0-9._-]+\.db$/;
const MCP_SERVER_ID_RE = /^mcps_[0-9a-f]{24}$/;
const MCP_PLAN_ID_RE = /^mcpp_[0-9a-f]{24}$/;
const MCP_CREDENTIAL_ID_RE = /^mcpc_[0-9a-f]{24}$/;
const MCP_PERMISSION_ID_RE = /^mcpm_[0-9a-f]{24}$/;
const PERMISSION_REQUEST_ID_RE = /^perm_[0-9a-f]{24}$/;
const COMPUTER_SESSION_ID_RE = /^csess_[0-9a-f]{24}$/;
const COMPUTER_ACTION_ID_RE = /^cact_[0-9a-f]{24}$/;
const COMPUTER_CONTROL_ACTIONS = new Set(['start', 'pause', 'resume', 'cancel', 'recover']);
const VOICE_PROVIDERS = new Set(['fake', 'typeless']);
const VOICE_MODELS = new Set(['fake-model', 'typeless-1.0-lite', 'typeless-1.0-pro', 'typeless-1.0-max']);

const ALLOWED = new Set([
    'ready', 'refresh',
    'connect', 'logout', 'setCoreUrl',
    'chat/send', 'chat/new', 'chat/select', 'chat/worker',
    'task/select', 'task/filter', 'task/search', 'task/action',
    'proposal/decide', 'proposal/diff',
    'diff/open', 'artifact/open',
    'workspace/switch', 'workspace/bind',
    'checkpoint/action', 'memory/search', 'settings/update',
    'knowledge/refresh', 'knowledge/search', 'knowledge/select',
    'knowledge/reindex', 'knowledge/remove', 'knowledge/importPath', 'knowledge/addNote',
    'sync/refresh', 'sync/run', 'sync/retry', 'sync/resolve',
    'backup/create', 'backup/verify', 'backup/restore',
    'mcp/refresh', 'mcp/select', 'mcp/analyze', 'mcp/install', 'mcp/action',
    'mcp/credential', 'mcp/oauth', 'mcp/permission', 'mcp/assistant', 'mcp/update', 'mcp/updateInstall',
    'mcp/credential-remove', 'mcp/permission-revoke',
    'voice/refresh', 'voice/transcribe', 'voice/config', 'voice/credential',
    'permission/decide', 'worker/probe', 'worker/refresh',
    'computer/refresh', 'computer/select', 'computer/control', 'computer/decide',
    'computer/killswitch', 'computer/artifact',
    'usage/refresh', 'usage/provider'
]);

const MCP_ACTIONS = new Set(['start', 'stop', 'restart', 'health', 'disable', 'enable', 'uninstall', 'rollback']);

const TASK_ACTIONS = new Set(['dispatch', 'pause', 'resume', 'cancel', 'refresh']);
const CHECKPOINT_ACTIONS = new Set(['resume', 'cancel']);

function safeText(value, max) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || text.length > max) return null;
    return text;
}

function safeUrl(value) {
    const text = safeText(value, 500);
    if (!text) return null;
    if (!/^https?:\/\/[^\s]+$/i.test(text)) return null;
    return text.replace(/\/+$/, '');
}

/** @returns {object|null} a sanitized message, or null when invalid. */
function validateMessage(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const { type } = raw;
    if (typeof type !== 'string' || !ALLOWED.has(type)) return null;
    switch (type) {
        case 'ready':
        case 'refresh':
        case 'logout':
        case 'chat/new':
            return { type };
        case 'connect': {
            const coreUrl = safeUrl(raw.coreUrl);
            const username = safeText(raw.username, 256);
            const password = typeof raw.password === 'string' && raw.password.length <= 512 ? raw.password : null;
            if (!coreUrl || !username || !password) return null;
            return { type, coreUrl, username, password };
        }
        case 'setCoreUrl': {
            const coreUrl = safeUrl(raw.coreUrl);
            return coreUrl ? { type, coreUrl } : null;
        }
        case 'chat/send': {
            const text = safeText(raw.text, 8000);
            return text ? { type, text } : null;
        }
        case 'chat/select': {
            const conversationId = safeText(raw.conversationId, 64);
            return conversationId && /^stella_[0-9a-f]{16}$/.test(conversationId) ? { type, conversationId } : null;
        }
        case 'chat/worker': {
            const mode = raw.mode === 'manual' ? 'manual' : raw.mode === 'auto' ? 'auto' : null;
            if (!mode) return null;
            if (mode === 'auto') return { type, mode, workerId: null };
            const workerId = String(raw.workerId || '');
            return WORKER_ID_RE.test(workerId) ? { type, mode, workerId } : null;
        }
        case 'task/select': {
            if (raw.taskId === null || raw.taskId === undefined || raw.taskId === '') return { type, taskId: null };
            return TASK_ID_RE.test(String(raw.taskId)) ? { type, taskId: String(raw.taskId) } : null;
        }
        case 'task/filter': {
            const filter = safeText(raw.filter, 32) || 'all';
            return { type, filter };
        }
        case 'task/search': {
            if (typeof raw.query !== 'string' || raw.query.length > 100) return null;
            return { type, query: raw.query.trim() };
        }
        case 'task/action': {
            const taskId = String(raw.taskId || '');
            const action = String(raw.action || '');
            if (!TASK_ID_RE.test(taskId) || !TASK_ACTIONS.has(action)) return null;
            return { type, taskId, action };
        }
        case 'proposal/decide': {
            const proposalId = String(raw.proposalId || '');
            const decision = String(raw.decision || '');
            if (!PROPOSAL_ID_RE.test(proposalId) || !['approve', 'reject'].includes(decision)) return null;
            return { type, proposalId, decision };
        }
        case 'proposal/diff': {
            const proposalId = String(raw.proposalId || '');
            return PROPOSAL_ID_RE.test(proposalId) ? { type, proposalId } : null;
        }
        case 'diff/open': {
            const taskId = String(raw.taskId || '');
            const filePath = typeof raw.path === 'string' && raw.path.length > 0 && raw.path.length <= 500 ? raw.path : null;
            return TASK_ID_RE.test(taskId) ? { type, taskId, path: filePath } : null;
        }
        case 'artifact/open': {
            const taskId = String(raw.taskId || '');
            const artifactId = String(raw.artifactId || '');
            if (!TASK_ID_RE.test(taskId) || !/^art_[0-9a-f]{24}$/.test(artifactId)) return null;
            return { type, taskId, artifactId };
        }
        case 'workspace/switch': {
            const workspaceId = String(raw.workspaceId || '');
            return WORKSPACE_ID_RE.test(workspaceId) ? { type, workspaceId } : null;
        }
        case 'workspace/bind':
            return { type };
        case 'checkpoint/action': {
            const checkpointId = String(raw.checkpointId || '');
            const action = String(raw.action || '');
            if (!CHECKPOINT_ID_RE.test(checkpointId) || !CHECKPOINT_ACTIONS.has(action)) return null;
            return { type, checkpointId, action };
        }
        case 'memory/search': {
            const query = safeText(raw.query, 200);
            return query ? { type, query } : null;
        }
        case 'voice/refresh':
            return { type };
        case 'voice/transcribe': {
            const audioBase64 = typeof raw.audioBase64 === 'string' && raw.audioBase64.length > 0 && raw.audioBase64.length <= 12 * 1024 * 1024
                ? raw.audioBase64 : null;
            if (!audioBase64 || !/^[A-Za-z0-9+/=]+$/.test(audioBase64)) return null;
            const mimeType = ['audio/webm', 'audio/ogg', 'audio/wav'].includes(raw.mimeType) ? raw.mimeType : 'audio/webm';
            const mode = raw.mode === 'task' ? 'task' : 'dictate';
            return { type, audioBase64, mimeType, mode };
        }
        case 'voice/config': {
            const provider = VOICE_PROVIDERS.has(raw.provider) ? raw.provider : null;
            const model = VOICE_MODELS.has(raw.model) ? raw.model : null;
            if (!provider || !model) return null;
            const mode = raw.mode === 'task' ? 'task' : 'dictate';
            return { type, provider, model, mode, storeTranscript: raw.storeTranscript === true };
        }
        case 'voice/credential': {
            const apiKey = typeof raw.apiKey === 'string' && /^tls_sk_[A-Za-z0-9_-]{8,}$/.test(raw.apiKey) ? raw.apiKey : null;
            return apiKey ? { type, apiKey } : null;
        }
        case 'permission/decide': {
            const requestId = String(raw.requestId || '');
            const decision = raw.decision === 'approve' ? 'approve' : raw.decision === 'deny' ? 'deny' : null;
            if (!PERMISSION_REQUEST_ID_RE.test(requestId) || !decision) return null;
            return { type, requestId, decision, remember: raw.remember === true };
        }
        case 'worker/probe': {
            const workerId = String(raw.workerId || '');
            return WORKER_ID_RE.test(workerId) ? { type, workerId } : null;
        }
        case 'worker/refresh':
            return { type };
        case 'computer/refresh':
            return { type };
        case 'computer/select': {
            if (raw.sessionId === null || raw.sessionId === undefined || raw.sessionId === '') return { type, sessionId: null };
            const sessionId = String(raw.sessionId);
            return COMPUTER_SESSION_ID_RE.test(sessionId) ? { type, sessionId } : null;
        }
        case 'computer/control': {
            const sessionId = String(raw.sessionId || '');
            const action = String(raw.action || '');
            if (!COMPUTER_SESSION_ID_RE.test(sessionId) || !COMPUTER_CONTROL_ACTIONS.has(action)) return null;
            return { type, sessionId, action };
        }
        case 'computer/decide': {
            const actionId = String(raw.actionId || '');
            const decision = raw.decision === 'approve' ? 'approve' : raw.decision === 'deny' ? 'deny' : null;
            if (!COMPUTER_ACTION_ID_RE.test(actionId) || !decision) return null;
            return { type, actionId, decision };
        }
        case 'computer/killswitch': {
            if (typeof raw.engaged !== 'boolean') return null;
            const reason = raw.reason === undefined || raw.reason === null ? null : safeText(raw.reason, 200);
            return { type, engaged: raw.engaged, reason };
        }
        case 'computer/artifact': {
            const artifactId = String(raw.artifactId || '');
            return /^cart_[0-9a-f]{24}$/.test(artifactId) ? { type, artifactId } : null;
        }
        case 'usage/refresh': {
            if (raw.providerId === undefined || raw.providerId === null) return { type, providerId: null };
            const providerId = String(raw.providerId);
            return /^[a-z][a-z0-9_]{1,63}$/.test(providerId) ? { type, providerId } : null;
        }
        case 'usage/provider': {
            const providerId = String(raw.providerId || '');
            if (!/^[a-z][a-z0-9_]{1,63}$/.test(providerId)) return null;
            if (typeof raw.enabled !== 'boolean') return null;
            return { type, providerId, enabled: raw.enabled };
        }
        case 'knowledge/refresh':
            return { type };
        case 'knowledge/search': {
            const query = safeText(raw.query, 300);
            return query ? { type, query } : null;
        }
        case 'knowledge/select': {
            const sourceId = String(raw.sourceId || '');
            return KNOWLEDGE_SOURCE_ID_RE.test(sourceId) ? { type, sourceId } : null;
        }
        case 'knowledge/reindex':
        case 'knowledge/remove': {
            const sourceId = String(raw.sourceId || '');
            return KNOWLEDGE_SOURCE_ID_RE.test(sourceId) ? { type, sourceId } : null;
        }
        case 'knowledge/importPath': {
            const filePath = safeText(raw.path, 500);
            return filePath && !filePath.includes('\u0000') ? { type, path: filePath } : null;
        }
        case 'knowledge/addNote': {
            const title = safeText(raw.title, 300);
            if (typeof raw.content !== 'string' || !raw.content.trim() || raw.content.length > 20000) return null;
            return title ? { type, title, content: raw.content.trim() } : null;
        }
        case 'sync/refresh':
            return { type };
        case 'sync/run':
        case 'sync/retry':
        case 'backup/create':
            return { type };
        case 'sync/resolve': {
            const conflictId = String(raw.conflictId || '');
            const resolution = raw.resolution === 'deferred' ? 'deferred' : 'local_wins';
            return SYNC_CONFLICT_ID_RE.test(conflictId) ? { type, conflictId, resolution } : null;
        }
        case 'backup/verify':
        case 'backup/restore': {
            const name = String(raw.name || '');
            return BACKUP_NAME_RE.test(name) && name.length <= 200 ? { type, name } : null;
        }
        case 'mcp/refresh':
            return { type };
        case 'mcp/select': {
            const serverId = String(raw.serverId || '');
            return MCP_SERVER_ID_RE.test(serverId) ? { type, serverId } : null;
        }
        case 'mcp/analyze': {
            const serverId = raw.serverId === undefined || raw.serverId === null ? null : String(raw.serverId);
            if (serverId && !MCP_SERVER_ID_RE.test(serverId)) return null;
            return { type, serverId };
        }
        case 'mcp/install':
        case 'mcp/updateInstall': {
            const planId = String(raw.planId || '');
            const approvalHash = String(raw.approvalHash || '');
            if (!MCP_PLAN_ID_RE.test(planId) || !/^[0-9a-f]{64}$/.test(approvalHash)) return null;
            return { type, planId, approvalHash };
        }
        case 'mcp/action': {
            const serverId = String(raw.serverId || '');
            const action = String(raw.action || '');
            if (!MCP_SERVER_ID_RE.test(serverId) || !MCP_ACTIONS.has(action)) return null;
            const version = raw.version === undefined ? null : Number(raw.version);
            if (version !== null && (!Number.isInteger(version) || version < 1 || version > 100000)) return null;
            return { type, serverId, action, version };
        }
        case 'mcp/credential': {
            const serverId = String(raw.serverId || '');
            if (!MCP_SERVER_ID_RE.test(serverId)) return null;
            const key = raw.key === undefined ? null : safeText(raw.key, 64);
            const kind = raw.kind === undefined ? null : safeText(raw.kind, 32);
            return { type, serverId, key, kind };
        }
        case 'mcp/oauth': {
            const serverId = String(raw.serverId || '');
            return MCP_SERVER_ID_RE.test(serverId) ? { type, serverId } : null;
        }
        case 'mcp/permission': {
            const serverId = String(raw.serverId || '');
            if (!MCP_SERVER_ID_RE.test(serverId)) return null;
            const workerId = raw.workerId === undefined ? null : String(raw.workerId);
            if (workerId && !WORKER_ID_RE.test(workerId)) return null;
            const toolName = raw.toolName === undefined ? null : safeText(raw.toolName, 128);
            return { type, serverId, workerId, toolName };
        }
        case 'mcp/assistant': {
            const text = safeText(raw.text, 1000);
            return text ? { type, text } : null;
        }
        case 'mcp/update': {
            const serverId = String(raw.serverId || '');
            return MCP_SERVER_ID_RE.test(serverId) ? { type, serverId } : null;
        }
        case 'mcp/credential-remove': {
            const serverId = String(raw.serverId || '');
            const credentialId = String(raw.credentialId || '');
            if (!MCP_SERVER_ID_RE.test(serverId) || !MCP_CREDENTIAL_ID_RE.test(credentialId)) return null;
            return { type, serverId, credentialId };
        }
        case 'mcp/permission-revoke': {
            const permissionId = String(raw.permissionId || '');
            return MCP_PERMISSION_ID_RE.test(permissionId) ? { type, permissionId } : null;
        }
        case 'settings/update': {
            if (!raw.patch || typeof raw.patch !== 'object' || Array.isArray(raw.patch)) return null;
            const source = raw.patch;
            const patch = {};
            if (source.coreUrl !== undefined) {
                const coreUrl = safeUrl(source.coreUrl);
                if (!coreUrl) return null;
                patch.coreUrl = coreUrl;
            }
            for (const key of ['refreshIntervalSeconds', 'taskLimit']) {
                if (source[key] !== undefined) {
                    const n = Number(source[key]);
                    if (!Number.isFinite(n) || n < 0 || n > 3600) return null;
                    patch[key] = Math.floor(n);
                }
            }
            if (source.autoBindRepository !== undefined) {
                if (typeof source.autoBindRepository !== 'boolean') return null;
                patch.autoBindRepository = source.autoBindRepository;
            }
            if (source.fontSize !== undefined) {
                if (source.fontSize !== 'normal' && source.fontSize !== 'large') return null;
                patch.fontSize = source.fontSize;
            }
            return Object.keys(patch).length ? { type, patch } : null;
        }
        default:
            return null;
    }
}

module.exports = {
    validateMessage, ALLOWED, TASK_ACTIONS, CHECKPOINT_ACTIONS, ID_RE, WORKER_ID_RE
};
