/**
 * ACP RuntimeAdapter.
 *
 * Comet remains the orchestrator: this adapter only creates an ACP session,
 * forwards a prompt and normalizes the agent's updates into the runtime
 * `onEvent` contract. It never writes Task/DB state itself.
 */
const { AcpClient } = require('./acpClient');
const { getWorkspacePath } = require('../workspace');

const CLIENT_INFO = { name: 'project-comet', title: 'Project Comet', version: '1.0.0' };
const CONTEXT_LIMIT_GUESS = null;

function classifyAcpError(err) {
    const code = (err && err.code) || 'ACP_FAILED';
    const map = {
        ACP_TIMEOUT: { retryable: true, category: 'timeout' },
        ACP_PROCESS_EXITED: { retryable: true, category: 'crash' },
        ACP_PROCESS_ERROR: { retryable: false, category: 'runtime_unavailable' },
        ACP_COMMAND_NOT_ALLOWED: { retryable: false, category: 'policy' },
        ACP_PROTOCOL_ERROR: { retryable: false, category: 'protocol' },
        ACP_CLOSED: { retryable: false, category: 'cancelled' }
    };
    const meta = map[code] || { retryable: false, category: 'failure' };
    return { code, message: (err && err.message) || 'ACP agent failed', ...meta };
}

function contentText(content) {
    if (!content) return null;
    if (typeof content === 'string') return content;
    if (content.type === 'text' && typeof content.text === 'string') return content.text;
    return null;
}

function toolKindToRisk(kind) {
    const value = String(kind || '').toLowerCase();
    if (['edit', 'delete', 'move', 'write'].includes(value)) return 'write';
    if (['execute', 'terminal', 'shell'].includes(value)) return 'high';
    if (['fetch', 'http'].includes(value)) return 'high';
    return 'read';
}

function normalizeUpdate(update) {
    if (!update || typeof update !== 'object') return [];
    const events = [];
    switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
            const text = contentText(update.content);
            if (text) events.push({ type: 'text.delta', content: text, messageId: update.messageId || null });
            break;
        }
        case 'agent_thought_chunk': {
            const text = contentText(update.content);
            if (text) events.push({ type: 'reasoning.delta', content: text, messageId: update.messageId || null });
            break;
        }
        case 'tool_call': {
            const call = update.toolCall || update;
            events.push({
                type: 'tool.started',
                tool: String(call.title || call.kind || call.toolCallId || 'tool').slice(0, 200),
                callId: call.toolCallId || null,
                kind: call.kind || null,
                risk: toolKindToRisk(call.kind),
                status: call.status || null
            });
            break;
        }
        case 'tool_call_update': {
            const status = String(update.status || '').toLowerCase();
            events.push({
                type: status === 'completed' || status === 'failed' ? 'tool.completed' : 'tool.updated',
                callId: update.toolCallId || null,
                status: status || null,
                risk: toolKindToRisk(update.kind),
                isError: status === 'failed'
            });
            break;
        }
        case 'plan': {
            events.push({
                type: 'plan.updated',
                entries: Array.isArray(update.entries)
                    ? update.entries.slice(0, 100).map((entry) => ({
                        content: String(entry.content || '').slice(0, 1000),
                        priority: entry.priority || null,
                        status: entry.status || null
                    }))
                    : []
            });
            break;
        }
        case 'usage_update': {
            events.push({ type: 'usage.updated', used: update.used || null, size: update.size || null, cost: update.cost || null });
            break;
        }
        case 'current_mode_update':
            events.push({ type: 'log', level: 'info', message: `ACP mode: ${update.currentModeId || 'unknown'}` });
            break;
        default:
            break;
    }
    return events;
}

class AcpRuntime {
    constructor({
        name = 'acp', version = '1.0.0', clientFactory = null, config = {}, configResolver = null,
        timeoutMs = 600000
    } = {}) {
        this.name = name;
        this.version = version;
        this.config = config || {};
        this.configResolver = configResolver;
        this.clientFactory = clientFactory;
        this.timeoutMs = timeoutMs;
        this.capabilities = { streaming: true, structuredEvents: true, cancellation: true, checkpointing: false, acp: true };
    }

    _client(ctx = null) {
        const config = typeof this.configResolver === 'function'
            ? this.configResolver(ctx || {})
            : this.config;
        if (this.clientFactory) return this.clientFactory(config);
        return new AcpClient({
            command: config.command,
            args: config.args || [],
            cwd: config.cwd || undefined,
            env: config.env || {},
            envKeys: config.envKeys || [],
            timeoutMs: config.startupTimeoutMs || 15000,
            allowedCommands: config.allowedCommands || null
        });
    }

    async probe() {
        let client = null;
        try {
            client = this._client();
            client.start();
            const result = await client.request('initialize', {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                clientInfo: CLIENT_INFO
            }, { timeoutMs: this.config.startupTimeoutMs || 15000 });
            if (!result || result.protocolVersion !== 1) {
                return { available: false, version: null, reason: 'acp_protocol_unsupported' };
            }
            return {
                available: true,
                version: result.agentInfo && result.agentInfo.version ? result.agentInfo.version : null,
                protocolVersion: result.protocolVersion,
                agent: result.agentInfo || null,
                capabilities: result.agentCapabilities || {},
                reason: null
            };
        } catch (err) {
            return { available: false, version: null, reason: (err && err.code) || 'acp_probe_failed' };
        } finally {
            if (client) await client.close().catch(() => {});
        }
    }

    async run(ctx = {}) {
        if (!ctx.prompt) {
            return { outcome: 'failed', result: null, events: [], error: { code: 'ACP_PROMPT_REQUIRED', retryable: false, message: 'prompt is required' } };
        }
        const emit = typeof ctx.onEvent === 'function' ? ctx.onEvent : () => {};
        const client = this._client(ctx);
        let sessionId = null;
        let cancelled = false;
        let text = '';
        let usage = null;
        const onAbort = () => {
            cancelled = true;
            if (sessionId) client.notify('session/cancel', { sessionId });
        };
        if (ctx.signal) {
            if (ctx.signal.aborted) return { outcome: 'aborted', result: null, events: [], error: { code: 'ABORTED', retryable: false } };
            ctx.signal.addEventListener('abort', onAbort, { once: true });
        }

        try {
            client.start();
            const init = await client.request('initialize', {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                clientInfo: CLIENT_INFO
            }, { timeoutMs: this.config.startupTimeoutMs || 15000 });
            if (!init || init.protocolVersion !== 1) {
                throw Object.assign(new Error('ACP agent does not support protocol version 1'), { code: 'ACP_PROTOCOL_UNSUPPORTED' });
            }
            emit({ type: 'agent.connected', agent: init.agentInfo || null, protocolVersion: init.protocolVersion });

            client.onNotification = (method, params) => {
                if (method !== 'session/update') return;
                if (params.sessionId && sessionId && params.sessionId !== sessionId) return;
                for (const event of normalizeUpdate(params.update)) {
                    if (event.type === 'text.delta') text += event.content;
                    if (event.type === 'usage.updated') usage = { used: event.used, size: event.size, cost: event.cost };
                    emit(event);
                }
            };
            client.onRequest = async (method, params) => {
                if (method !== 'session/request_permission') {
                    throw Object.assign(new Error(`unsupported ACP client method: ${method}`), { rpcCode: -32601 });
                }
                const toolCall = params.toolCall || {};
                const toolName = String(toolCall.title || toolCall.kind || toolCall.toolCallId || 'tool').slice(0, 200);
                const risk = toolKindToRisk(toolCall.kind);
                if (typeof ctx.permissionHandler !== 'function') {
                    return { outcome: { outcome: 'cancelled' } };
                }
                const decision = await ctx.permissionHandler({
                    toolName,
                    callId: toolCall.toolCallId || null,
                    kind: toolCall.kind || null,
                    risk,
                    options: Array.isArray(params.options) ? params.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })) : []
                });
                if (!decision || decision.allow !== true) {
                    return { outcome: { outcome: 'cancelled' } };
                }
                const selected = decision.optionId
                    || ((params.options || []).find((o) => String(o.kind).startsWith('allow')) || {}).optionId
                    || ((params.options || [])[0] || {}).optionId;
                if (!selected) return { outcome: { outcome: 'cancelled' } };
                return { outcome: { outcome: 'selected', optionId: selected } };
            };

            const cwd = ctx.workspaceId ? getWorkspacePath(ctx.workspaceId) : (this.config.cwd || process.cwd());
            const session = await client.request('session/new', { cwd, mcpServers: [] }, { timeoutMs: this.config.startupTimeoutMs || 15000 });
            sessionId = session && session.sessionId;
            if (!sessionId) throw Object.assign(new Error('ACP agent did not return a sessionId'), { code: 'ACP_SESSION_INVALID' });

            if (cancelled) {
                client.notify('session/cancel', { sessionId });
                return { outcome: 'aborted', result: null, events: [], error: { code: 'ABORTED', retryable: false } };
            }

            const result = await client.request('session/prompt', {
                sessionId,
                prompt: [{ type: 'text', text: String(ctx.prompt) }]
            }, { timeoutMs: ctx.timeoutMs || this.timeoutMs });

            const stopReason = result && result.stopReason;
            if (cancelled || stopReason === 'cancelled') {
                return { outcome: 'aborted', result: null, events: [], error: { code: 'ABORTED', retryable: false } };
            }
            if (stopReason === 'end_turn') {
                return { outcome: 'completed', result: text ? text.slice(0, 8000) : null, events: [], error: null, usage };
            }
            return {
                outcome: 'failed',
                result: null,
                events: [],
                error: {
                    code: `ACP_${String(stopReason || 'unknown').toUpperCase()}`,
                    retryable: stopReason === 'max_tokens' || stopReason === 'max_turn_requests',
                    message: `ACP turn stopped: ${stopReason || 'unknown'}`
                }
            };
        } catch (err) {
            if (cancelled) return { outcome: 'aborted', result: null, events: [], error: { code: 'ABORTED', retryable: false } };
            const classified = classifyAcpError(err);
            return { outcome: classified.category === 'timeout' ? 'timeout' : 'failed', result: null, events: [], error: classified };
        } finally {
            if (ctx.signal) {
                try { ctx.signal.removeEventListener('abort', onAbort); } catch { /* gone */ }
            }
            if (sessionId) {
                try { client.notify('session/cancel', { sessionId }); } catch { /* closing */ }
            }
            try { emit({ type: 'agent.disconnected', sessionId }); } catch { /* observer */ }
            await client.close().catch(() => {});
        }
    }
}

function createAcpRuntime(options = {}) {
    return new AcpRuntime(options);
}

module.exports = { AcpRuntime, createAcpRuntime, normalizeUpdate, toolKindToRisk, classifyAcpError };
