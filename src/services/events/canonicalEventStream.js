/**
 * P9 Canonical Event Stream.
 *
 * One envelope for every Worker runtime:
 *   { eventId, streamId, seq, type, taskId, runId, workerId, dispatchId, data, createdAt }
 *
 * - seq is allocated by the stream row inside the same SQLite transaction, so a
 *   reconnect with Last-Event-ID can replay every missing event exactly once.
 * - payloads are redacted and bounded; credentials and audio never enter.
 * - live subscribers are an optimization; SQLite is the replay authority.
 */
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { redactSecrets } = require('../mcp/secretStore');

const SCHEMA_VERSION = 1;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_TEXT_CHARS = 8000;
const SECRET_KEY_RE = /(authorization|api[-_]?key|password|secret|token|cookie|credential)/i;

const EVENT_TYPES = [
    'run.started', 'run.completed', 'run.failed', 'run.cancelled',
    'run.runtime_started', 'run.runtime_completed', 'run.runtime_failed',
    'dispatch.created', 'dispatch.queued', 'dispatch.blocked',
    'message.started', 'message.delta', 'message.completed',
    'reasoning.delta',
    'tool.started', 'tool.updated', 'tool.completed',
    'permission.requested', 'permission.resolved',
    'plan.updated', 'usage.updated',
    'agent.connected', 'agent.disconnected',
    // P10 Computer Use. Screenshots are referenced by artifact id only; the
    // bytes never enter a canonical event payload.
    'computer.session.created', 'computer.session.started', 'computer.session.paused',
    'computer.session.resumed', 'computer.session.completed', 'computer.session.failed',
    'computer.session.cancelled',
    'computer.action.requested', 'computer.action.approved', 'computer.action.denied',
    'computer.action.started', 'computer.action.completed', 'computer.action.failed',
    'log'
];

function safeString(value) {
    if (typeof value !== 'string') return null;
    return redactSecrets(value).slice(0, MAX_TEXT_CHARS);
}

function redactValue(value, depth = 0) {
    if (depth > 6) return '[TRUNCATED]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return safeString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.slice(0, 100).map((item) => redactValue(item, depth + 1));
    if (typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            if (SECRET_KEY_RE.test(key)) { out[key] = '[REDACTED]'; continue; }
            out[key] = redactValue(item, depth + 1);
        }
        return out;
    }
    return null;
}

function boundPayload(data) {
    const redacted = redactValue(data || {});
    let json;
    try { json = JSON.stringify(redacted); } catch { json = '{}'; }
    if (Buffer.byteLength(json, 'utf8') <= MAX_PAYLOAD_BYTES) {
        return { schemaVersion: SCHEMA_VERSION, ...redacted };
    }
    return {
        schemaVersion: SCHEMA_VERSION,
        truncated: true,
        preview: json.slice(0, 8000)
    };
}

function isKnownType(type) {
    return typeof type === 'string' && EVENT_TYPES.includes(type);
}

/** Normalize a legacy runtime event without letting an unknown type through. */
function normalizeRuntimeEvent(raw, meta = {}) {
    if (!raw || typeof raw !== 'object' || typeof raw.type !== 'string') return null;
    const map = {
        runtime_started: 'run.runtime_started',
        runtime_completed: 'run.runtime_completed',
        runtime_failed: 'run.runtime_failed'
    };
    const type = map[raw.type] || raw.type;
    if (!isKnownType(type)) return null;
    const { type: _ignored, ...rest } = raw;
    return { type, data: { ...rest, source: meta.source || 'runtime' } };
}

class CanonicalEventStream {
    constructor({ db = null, logger = console, maxSubscribers = 50 } = {}) {
        this.db = db;
        this.logger = logger;
        this.maxSubscribers = maxSubscribers;
        this.listeners = new Map(); // streamId -> Set(listener)
    }

    _uow(fn) { return withUnitOfWork(fn, { db: this.db }); }

    open({ ownerId, taskId, runId = null, workerId = null, dispatchId = null }) {
        if (!ownerId) throw Object.assign(new Error('ownerId is required'), { status: 400, code: 'EVENT_OWNER_REQUIRED' });
        if (!taskId) throw Object.assign(new Error('taskId is required'), { status: 400, code: 'EVENT_TASK_REQUIRED' });
        return this._uow((repos) => repos.eventStreams.create({ ownerId, taskId, runId, workerId, dispatchId }));
    }

    append({ streamId, type, data = {} }) {
        if (!isKnownType(type)) {
            throw Object.assign(new Error(`unknown canonical event type: ${type}`), { status: 400, code: 'EVENT_TYPE_INVALID' });
        }
        const payload = boundPayload(data);
        const event = this._uow((repos) => repos.eventStreams.append({ streamId, type, payload }));
        this._publish(event);
        return event;
    }

    appendRuntime({ streamId, raw, meta = {} }) {
        const normalized = normalizeRuntimeEvent(raw, meta);
        if (!normalized) return null;
        return this.append({ streamId, type: normalized.type, data: normalized.data });
    }

    close(streamId) {
        return this._uow((repos) => repos.eventStreams.close(streamId));
    }

    get(streamId, ownerId) {
        return this._uow((repos) => repos.eventStreams.getOwned(streamId, ownerId));
    }

    latestForTask(taskId, ownerId) {
        return this._uow((repos) => repos.eventStreams.latestForTask(taskId, ownerId));
    }

    list({ streamId, ownerId, since = 0, limit = 1000 }) {
        const stream = this.get(streamId, ownerId);
        if (!stream) throw Object.assign(new Error('event stream not found'), { status: 404, code: 'EVENT_STREAM_NOT_FOUND' });
        return this._uow((repos) => repos.eventStreams.list(streamId, { since, limit }));
    }

    listForTask({ taskId, ownerId, since = 0, limit = 1000 }) {
        const stream = this.latestForTask(taskId, ownerId);
        if (!stream) return { stream: null, events: [] };
        return { stream, events: this._uow((repos) => repos.eventStreams.list(stream.streamId, { since, limit })) };
    }

    subscribe(streamId, listener) {
        if (!this.listeners.has(streamId)) this.listeners.set(streamId, new Set());
        const set = this.listeners.get(streamId);
        if (set.size >= this.maxSubscribers) {
            throw Object.assign(new Error('too many event subscribers'), { status: 429, code: 'EVENT_SUBSCRIBER_LIMIT' });
        }
        set.add(listener);
        return () => {
            set.delete(listener);
            if (!set.size) this.listeners.delete(streamId);
        };
    }

    _publish(event) {
        const set = this.listeners.get(event.streamId);
        if (!set) return;
        for (const listener of set) {
            try { listener(event); } catch (err) {
                if (this.logger && this.logger.warn) this.logger.warn('[events] subscriber failed:', err && err.message);
            }
        }
    }

    subscriberCount(streamId) {
        return (this.listeners.get(streamId) || new Set()).size;
    }
}

module.exports = {
    CanonicalEventStream,
    normalizeRuntimeEvent,
    boundPayload,
    isKnownType,
    EVENT_TYPES,
    SCHEMA_VERSION,
    MAX_PAYLOAD_BYTES
};
