// P4-7 Persistent Memory Layer.
//
// Conversation / Task / Plan / Execution can produce long-lived, identifiable,
// updatable, deletable Memory records. This phase is a persistence primitive
// only — no embeddings, no vector search, no semantic retrieval, no automatic
// extraction/summarization (those belong to P4-8 / Memory Intelligence).
//
// Memory:
//   { memoryId, ownerId, workspaceId, conversationId, taskId,
//     scope, type, content, metadata, importance, status, version,
//     createdAt, updatedAt }
//
// memoryId:  memory_<24 hex>
// ownerId:   server-side identity, never accepted from the client.
// workspaceId: nullable; when set, verified through WorkspaceService.
// conversationId: nullable; format-validated only (conversation metadata is
//   client-side localStorage state — the backend does not claim to validate
//   conversation-to-space membership).
// taskId: nullable; format-validated; workspace/task hierarchy is verified
//   when a task lookup is available, otherwise format-level only (never faked).
//
// scope (server-derived, never trusted from client):
//   global       workspaceId=null, conversationId=null, taskId=null
//   workspace    workspaceId!=null, conversationId=null, taskId=null
//   conversation conversationId!=null (taskId=null)
//   task         taskId!=null
//
// Lifecycle: active -> archived -> active; active|archived -> deleted.
// deleted is terminal soft-delete (row kept, never resurrected).
//
// Concurrency: optimistic CAS via version (create=1, success => version+1,
// mismatch => MEMORY_VERSION_CONFLICT).
//
// Persistence mirrors TaskService/TaskQueueService: DbMemoryStore (Neon
// agent_memories table when DATABASE_URL is set, lazy additive DDL,
// parameterized queries only) with process-local MemoryMemoryStore fallback.
// No vector column, no pgvector, no embeddings.
const crypto = require('crypto');
const db = require('../db/db');

const TYPES = ['fact', 'preference', 'decision', 'context', 'lesson', 'summary'];
const STATUSES = ['active', 'archived', 'deleted'];
const SCOPES = ['global', 'workspace', 'conversation', 'task'];

const CONTENT_MAX = 10000;
const METADATA_MAX_BYTES = 8192;
const LIST_DEFAULT_LIMIT = 20;
const LIST_MAX_LIMIT = 100;

const MEMORY_ID_RE = /^memory_[0-9a-f]{24}$/;
const TASK_ID_RE = /^task_[0-9a-f]{24}$/;
const CONVERSATION_ID_RE = /^conversation-[a-zA-Z0-9][a-zA-Z0-9._-]{0,114}$/;

function memoryError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function iso(v) {
    if (!v) return new Date(0).toISOString();
    if (v instanceof Date) return v.toISOString();
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function checkOwner(ownerId) {
    if (!ownerId || typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 256) {
        throw memoryError(400, 'MEMORY_FORBIDDEN', 'ownerId is required');
    }
    return ownerId.trim();
}

function checkMemoryId(memoryId) {
    if (typeof memoryId !== 'string' || !MEMORY_ID_RE.test(memoryId)) {
        throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
    }
    return memoryId;
}

function checkType(type) {
    if (typeof type !== 'string' || !TYPES.includes(type)) {
        throw memoryError(400, 'MEMORY_INVALID_TYPE', `type must be one of: ${TYPES.join(', ')}`);
    }
    return type;
}

function checkImportance(importance) {
    if (typeof importance !== 'number' || !Number.isInteger(importance) || importance < 1 || importance > 5) {
        throw memoryError(400, 'MEMORY_INVALID_IMPORTANCE', 'importance must be an integer 1..5');
    }
    return importance;
}

function checkContent(content) {
    if (typeof content !== 'string' || !content.trim()) {
        throw memoryError(400, 'MEMORY_INVALID_CONTENT', 'content must be a non-empty string');
    }
    const trimmed = content.trim();
    if (trimmed.length > CONTENT_MAX) {
        throw memoryError(400, 'MEMORY_INVALID_CONTENT', `content must be at most ${CONTENT_MAX} characters`);
    }
    return trimmed;
}

function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

function checkMetadata(metadata) {
    if (metadata === undefined || metadata === null) return {};
    if (!isPlainObject(metadata)) {
        throw memoryError(400, 'MEMORY_INVALID_METADATA', 'metadata must be a plain object');
    }
    let serialized;
    try {
        serialized = JSON.stringify(metadata);
    } catch {
        throw memoryError(400, 'MEMORY_INVALID_METADATA', 'metadata must be JSON-serializable');
    }
    if (serialized === undefined) {
        throw memoryError(400, 'MEMORY_INVALID_METADATA', 'metadata must be JSON-serializable');
    }
    if (Buffer.byteLength(serialized, 'utf8') > METADATA_MAX_BYTES) {
        throw memoryError(400, 'MEMORY_INVALID_METADATA', `metadata must be at most ${METADATA_MAX_BYTES} bytes`);
    }
    // Reject non-JSON values that survived stringify as null lossy-ness is
    // acceptable, but functions/symbols/undefined inside arrays become null —
    // walk the original to forbid them explicitly. No execution of metadata.
    const stack = [metadata];
    const seen = new Set();
    while (stack.length) {
        const cur = stack.pop();
        if (cur && typeof cur === 'object') {
            if (seen.has(cur)) continue;
            seen.add(cur);
            if (Array.isArray(cur)) {
                for (const item of cur) {
                    if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'undefined') {
                        throw memoryError(400, 'MEMORY_INVALID_METADATA', 'metadata must not contain executable values');
                    }
                    if (item && typeof item === 'object') stack.push(item);
                }
            } else {
                if (!isPlainObject(cur)) {
                    throw memoryError(400, 'MEMORY_INVALID_METADATA', 'metadata must contain plain objects only');
                }
                for (const [k, v] of Object.entries(cur)) {
                    if (typeof k !== 'string') {
                        throw memoryError(400, 'MEMORY_INVALID_METADATA', 'metadata keys must be strings');
                    }
                    if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'undefined') {
                        throw memoryError(400, 'MEMORY_INVALID_METADATA', 'metadata must not contain executable values');
                    }
                    if (v && typeof v === 'object') stack.push(v);
                }
            }
        }
    }
    if (metadata.relatedMemoryIds !== undefined) {
        if (!Array.isArray(metadata.relatedMemoryIds)) {
            throw memoryError(400, 'MEMORY_INVALID_METADATA', 'relatedMemoryIds must be an array');
        }
        for (const id of metadata.relatedMemoryIds) {
            if (typeof id !== 'string' || !MEMORY_ID_RE.test(id)) {
                throw memoryError(400, 'MEMORY_INVALID_METADATA', 'relatedMemoryIds must contain memory ids');
            }
        }
    }
    return metadata;
}

// Credential-like secret detection. Deliberately narrow: only explicit
// key=value assignments with a sensitive key name, known token prefixes,
// private-key blocks, database URLs, or bearer tokens. Plain prose that
// merely mentions the word "secret" (e.g. "our secret recipe") is allowed.
const SECRET_PATTERNS = [
    /sk-[A-Za-z0-9]{8,}/,
    /AKIA[0-9A-Z]{16}/,
    /ghp_[A-Za-z0-9]{8,}/,
    /gho_[A-Za-z0-9]{8,}/,
    /xox[bpas]-[A-Za-z0-9-]{8,}/,
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /postgres(?:ql)?:\/\/[^\s'"]+/i,
    /mongodb(?:\+srv)?:\/\/[^\s'"]+/i,
    /bearer\s+[A-Za-z0-9\-._~+/=]{8,}/i,
    /(?:api[_-]?key|password|passwd|pwd|auth[_-]?cookie|session[_-]?secret|worker[_-]?shared[_-]?secret|database[_-]?url|client[_-]?secret|access[_-]?token|refresh[_-]?token|credential)\s*[:=]\s*(?:"[^"]{2,}"|'[^']{2,}'|\S{2,})/i
];

function checkNoSecrets(content, metadata) {
    const haystack = `${content}\n${JSON.stringify(metadata || {})}`;
    for (const re of SECRET_PATTERNS) {
        if (re.test(haystack)) {
            throw memoryError(400, 'MEMORY_SECRET_CONTENT', 'content appears to contain credentials');
        }
    }
}

function checkWorkspaceId(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string' || !value.trim() || value.length > 256) {
        throw memoryError(400, 'MEMORY_SCOPE_INVALID', 'workspaceId is invalid');
    }
    return value.trim();
}

function checkConversationId(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string' || !CONVERSATION_ID_RE.test(value)) {
        throw memoryError(400, 'MEMORY_SCOPE_INVALID', 'conversationId must be a safe identifier');
    }
    return value;
}

function checkTaskId(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string' || !TASK_ID_RE.test(value)) {
        throw memoryError(400, 'MEMORY_SCOPE_INVALID', 'taskId has an invalid format');
    }
    return value;
}

function deriveScope({ workspaceId, conversationId, taskId }) {
    if (taskId) return 'task';
    if (conversationId) return 'conversation';
    if (workspaceId) return 'workspace';
    return 'global';
}

function publicView(row) {
    return {
        memoryId: row.memoryId,
        ownerId: row.ownerId,
        workspaceId: row.workspaceId,
        conversationId: row.conversationId,
        taskId: row.taskId,
        scope: row.scope,
        type: row.type,
        content: row.content,
        metadata: row.metadata,
        importance: row.importance,
        status: row.status,
        version: row.version,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
    };
}

// ---- Stores ----

class MemoryMemoryStore {
    constructor() {
        this.map = new Map(); // `${ownerId}\0${memoryId}` -> row
    }
    _key(ownerId, memoryId) {
        return `${ownerId}\0${memoryId}`;
    }
    async insert(row) {
        const key = this._key(row.ownerId, row.memoryId);
        if (this.map.has(key)) {
            throw memoryError(409, 'MEMORY_VERSION_CONFLICT', 'memory already exists');
        }
        this.map.set(key, { ...row });
    }
    async find(ownerId, memoryId) {
        const row = this.map.get(this._key(ownerId, memoryId));
        return row ? { ...row } : null;
    }
    async list(ownerId, filter = {}) {
        const out = [];
        for (const row of this.map.values()) {
            if (row.ownerId !== ownerId) continue;
            if (filter.status && row.status !== filter.status) continue;
            if (filter.workspaceId !== undefined && filter.workspaceId !== null && row.workspaceId !== filter.workspaceId) continue;
            if (filter.conversationId !== undefined && filter.conversationId !== null && row.conversationId !== filter.conversationId) continue;
            if (filter.taskId !== undefined && filter.taskId !== null && row.taskId !== filter.taskId) continue;
            if (filter.type && row.type !== filter.type) continue;
            out.push({ ...row });
        }
        out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.memoryId < b.memoryId ? -1 : 1));
        return out;
    }
    async casUpdate(ownerId, memoryId, expectedVersion, mutate) {
        const key = this._key(ownerId, memoryId);
        const row = this.map.get(key);
        if (!row) return null;
        if (row.version !== expectedVersion) {
            throw memoryError(409, 'MEMORY_VERSION_CONFLICT', 'version conflict');
        }
        const next = mutate({ ...row });
        next.version = row.version + 1;
        this.map.set(key, next);
        return { ...next };
    }
    clear() {
        this.map.clear();
    }
}

const MEMORY_DDL = `
    CREATE TABLE IF NOT EXISTS agent_memories (
        memory_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        workspace_id TEXT,
        conversation_id TEXT,
        task_id TEXT,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}',
        importance INT NOT NULL DEFAULT 3,
        status TEXT NOT NULL DEFAULT 'active',
        version INT NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
`;
const MEMORY_INDEXES = [
    'CREATE INDEX IF NOT EXISTS idx_memories_owner_status ON agent_memories (owner_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_memories_owner_ws_status ON agent_memories (owner_id, workspace_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_memories_owner_conv_status ON agent_memories (owner_id, conversation_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_memories_owner_task_status ON agent_memories (owner_id, task_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_memories_owner_type_status ON agent_memories (owner_id, type, status)'
];

class DbMemoryStore {
    constructor(getSql) {
        this._getSql = getSql;
        this._ready = false;
    }
    async _sql() {
        const sql = this._getSql();
        if (!sql) return null;
        if (!this._ready) {
            await sql.unsafe(MEMORY_DDL);
            for (const stmt of MEMORY_INDEXES) {
                await sql.unsafe(stmt);
            }
            this._ready = true;
        }
        return sql;
    }
    _fromRow(r) {
        return {
            memoryId: r.memory_id,
            ownerId: r.owner_id,
            workspaceId: r.workspace_id,
            conversationId: r.conversation_id,
            taskId: r.task_id,
            scope: deriveScope({ workspaceId: r.workspace_id, conversationId: r.conversation_id, taskId: r.task_id }),
            type: r.type,
            content: r.content,
            metadata: r.metadata || {},
            importance: r.importance,
            status: r.status,
            version: r.version,
            createdAt: iso(r.created_at),
            updatedAt: iso(r.updated_at)
        };
    }
    async insert(row) {
        const sql = await this._sql();
        if (!sql) throw memoryError(500, 'MEMORY_STORE_UNAVAILABLE', 'database unavailable');
        await sql`
            INSERT INTO agent_memories
                (memory_id, owner_id, workspace_id, conversation_id, task_id, type, content, metadata, importance, status, version, created_at, updated_at)
            VALUES
                (${row.memoryId}, ${row.ownerId}, ${row.workspaceId}, ${row.conversationId}, ${row.taskId},
                 ${row.type}, ${row.content}, ${JSON.stringify(row.metadata || {})}::jsonb,
                 ${row.importance}, ${row.status}, ${row.version}, ${row.createdAt}::timestamptz, ${row.updatedAt}::timestamptz)
        `;
    }
    async find(ownerId, memoryId) {
        const sql = await this._sql();
        if (!sql) throw memoryError(500, 'MEMORY_STORE_UNAVAILABLE', 'database unavailable');
        const rows = await sql`SELECT * FROM agent_memories WHERE memory_id = ${memoryId} AND owner_id = ${ownerId} LIMIT 1`;
        if (!rows || rows.length === 0) return null;
        return this._fromRow(rows[0]);
    }
    async list(ownerId, filter = {}) {
        const sql = await this._sql();
        if (!sql) throw memoryError(500, 'MEMORY_STORE_UNAVAILABLE', 'database unavailable');
        // Parameterized: fixed query shape, values bound by the driver.
        const rows = await sql`
            SELECT * FROM agent_memories
            WHERE owner_id = ${ownerId}
              AND (${filter.status || null}::text IS NULL OR status = ${filter.status || null}::text)
              AND (${filter.workspaceId || null}::text IS NULL OR workspace_id = ${filter.workspaceId || null}::text)
              AND (${filter.conversationId || null}::text IS NULL OR conversation_id = ${filter.conversationId || null}::text)
              AND (${filter.taskId || null}::text IS NULL OR task_id = ${filter.taskId || null}::text)
              AND (${filter.type || null}::text IS NULL OR type = ${filter.type || null}::text)
            ORDER BY created_at ASC, memory_id ASC
        `;
        return (rows || []).map((r) => this._fromRow(r));
    }
    async casUpdate(ownerId, memoryId, expectedVersion, fields) {
        const sql = await this._sql();
        if (!sql) throw memoryError(500, 'MEMORY_STORE_UNAVAILABLE', 'database unavailable');
        const rows = await sql`
            UPDATE agent_memories SET
                workspace_id = ${fields.workspaceId ?? null},
                conversation_id = ${fields.conversationId ?? null},
                task_id = ${fields.taskId ?? null},
                type = ${fields.type},
                content = ${fields.content},
                metadata = ${JSON.stringify(fields.metadata || {})}::jsonb,
                importance = ${fields.importance},
                status = ${fields.status},
                version = version + 1,
                updated_at = ${fields.updatedAt}::timestamptz
            WHERE memory_id = ${memoryId} AND owner_id = ${ownerId} AND version = ${expectedVersion}
            RETURNING *
        `;
        if (!rows || rows.length === 0) {
            const existing = await this.find(ownerId, memoryId);
            if (!existing) return null;
            throw memoryError(409, 'MEMORY_VERSION_CONFLICT', 'version conflict');
        }
        return this._fromRow(rows[0]);
    }
}

// ---- Service ----

class MemoryService {
    constructor(options = {}) {
        this.store = options.store || new MemoryMemoryStore();
        this.now = options.now || (() => Date.now());
        this.idGen = options.idGen || (() => `memory_${crypto.randomBytes(12).toString('hex')}`);
        // Optional server-side resolvers for hierarchy validation.
        // workspaceVerify: async (workspaceId, ownerId) => workspace | throws
        // taskLookup: async (taskId, ownerId) => task | null
        this.workspaceVerify = options.workspaceVerify || null;
        this.taskLookup = options.taskLookup || null;
    }

    static _shared = null;

    static default() {
        if (!MemoryService._shared) {
            const store = process.env.DATABASE_URL
                ? new DbMemoryStore(() => db.getSql())
                : new MemoryMemoryStore();
            let workspaceVerify = null;
            try {
                const { WorkspaceService } = require('./workspaceService');
                workspaceVerify = async (workspaceId, ownerId) => {
                    const svc = WorkspaceService.default();
                    const ws = await svc.getById(workspaceId, ownerId);
                    return ws;
                };
            } catch {}
            MemoryService._shared = new MemoryService({ store, workspaceVerify });
        }
        return MemoryService._shared;
    }

    static resetSharedMemoryForTests() {
        MemoryService._shared = null;
    }

    _nowIso() {
        return new Date(this.now()).toISOString();
    }

    async _verifyScope({ ownerId, workspaceId, conversationId, taskId }) {
        // Workspace ownership: verified through WorkspaceService when available.
        if (workspaceId && this.workspaceVerify) {
            try {
                await this.workspaceVerify(workspaceId, ownerId);
            } catch (err) {
                throw memoryError(403, 'MEMORY_FORBIDDEN', 'workspace is not accessible');
            }
        }
        // Task hierarchy: when a task lookup is available, enforce that the
        // task belongs to the owner and (if workspaceId given) to that
        // workspace. Without a lookup we only enforce id formats — never fake
        // a successful verification.
        if (taskId && this.taskLookup) {
            let task = null;
            try {
                task = await this.taskLookup(taskId, ownerId);
            } catch {
                task = null;
            }
            if (!task) {
                throw memoryError(403, 'MEMORY_FORBIDDEN', 'task is not accessible');
            }
            if (workspaceId && task.workspaceId && task.workspaceId !== workspaceId) {
                throw memoryError(400, 'MEMORY_SCOPE_INVALID', 'task does not belong to the given workspace');
            }
            if (task.ownerId && task.ownerId !== ownerId) {
                throw memoryError(403, 'MEMORY_FORBIDDEN', 'task is not accessible');
            }
        }
    }

    async createMemory(input) {
        const ownerId = checkOwner(input.ownerId);
        const type = checkType(input.type);
        const importance = input.importance === undefined ? 3 : checkImportance(input.importance);
        const content = checkContent(input.content);
        const metadata = checkMetadata(input.metadata);
        const workspaceId = checkWorkspaceId(input.workspaceId);
        const conversationId = checkConversationId(input.conversationId);
        const taskId = checkTaskId(input.taskId);
        checkNoSecrets(content, metadata);
        await this._verifyScope({ ownerId, workspaceId, conversationId, taskId });
        const nowIso = this._nowIso();
        const row = {
            memoryId: this.idGen(),
            ownerId,
            workspaceId,
            conversationId,
            taskId,
            scope: deriveScope({ workspaceId, conversationId, taskId }),
            type,
            content,
            metadata,
            importance,
            status: 'active',
            version: 1,
            createdAt: nowIso,
            updatedAt: nowIso
        };
        if (!MEMORY_ID_RE.test(row.memoryId)) {
            throw memoryError(500, 'MEMORY_INVALID', 'generated memory id is invalid');
        }
        await this.store.insert(row);
        return publicView(row);
    }

    async getMemory(ownerId, memoryId) {
        const owner = checkOwner(ownerId);
        checkMemoryId(memoryId);
        const row = await this.store.find(owner, memoryId);
        if (!row) {
            throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
        }
        if (row.status === 'deleted') {
            throw memoryError(404, 'MEMORY_DELETED', 'memory has been deleted');
        }
        return publicView(row);
    }

    async listMemories(ownerId, filters = {}) {
        const owner = checkOwner(ownerId);
        const out = {};
        if (filters.workspaceId !== undefined && filters.workspaceId !== null && filters.workspaceId !== '') {
            out.workspaceId = checkWorkspaceId(filters.workspaceId);
        }
        if (filters.conversationId !== undefined && filters.conversationId !== null && filters.conversationId !== '') {
            out.conversationId = checkConversationId(filters.conversationId);
        }
        if (filters.taskId !== undefined && filters.taskId !== null && filters.taskId !== '') {
            out.taskId = checkTaskId(filters.taskId);
        }
        if (filters.type !== undefined && filters.type !== null && filters.type !== '') {
            out.type = checkType(filters.type);
        }
        if (filters.status !== undefined && filters.status !== null && filters.status !== '') {
            if (!STATUSES.includes(filters.status) || filters.status === 'deleted') {
                // Deleted memories are never listable; anything else unknown is invalid.
                if (filters.status === 'deleted') {
                    throw memoryError(400, 'MEMORY_LIMIT_INVALID', 'deleted memories cannot be listed');
                }
                throw memoryError(400, 'MEMORY_LIMIT_INVALID', 'status filter is invalid');
            }
            out.status = filters.status;
        } else {
            out.status = 'active';
        }
        let limit = filters.limit === undefined ? LIST_DEFAULT_LIMIT : Number(filters.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) {
            throw memoryError(400, 'MEMORY_LIMIT_INVALID', `limit must be an integer 1..${LIST_MAX_LIMIT}`);
        }
        const rows = await this.store.list(owner, out);
        return rows.filter((r) => r.status !== 'deleted').slice(0, limit).map(publicView);
    }

    async updateMemory(ownerId, memoryId, patch = {}, expectedVersion) {
        const owner = checkOwner(ownerId);
        checkMemoryId(memoryId);
        if (expectedVersion === undefined || expectedVersion === null || !Number.isInteger(Number(expectedVersion))) {
            throw memoryError(409, 'MEMORY_VERSION_CONFLICT', 'expectedVersion is required');
        }
        const ev = Number(expectedVersion);
        const existing = await this.store.find(owner, memoryId);
        if (!existing) {
            throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
        }
        if (existing.status === 'deleted') {
            throw memoryError(409, 'MEMORY_DELETED', 'memory has been deleted');
        }
        const next = { ...existing };
        let touched = false;
        if (patch.type !== undefined) {
            next.type = checkType(patch.type);
            touched = true;
        }
        if (patch.content !== undefined) {
            next.content = checkContent(patch.content);
            touched = true;
        }
        if (patch.importance !== undefined) {
            next.importance = checkImportance(patch.importance);
            touched = true;
        }
        if (patch.metadata !== undefined) {
            next.metadata = checkMetadata(patch.metadata);
            touched = true;
        }
        if (patch.status !== undefined) {
            if (patch.status !== 'active' && patch.status !== 'archived') {
                throw memoryError(400, 'MEMORY_LIMIT_INVALID', 'status must be active or archived');
            }
            if (existing.status === 'deleted') {
                throw memoryError(409, 'MEMORY_DELETED', 'memory has been deleted');
            }
            next.status = patch.status;
            touched = true;
        }
        if (!touched) {
            throw memoryError(400, 'MEMORY_INVALID_CONTENT', 'patch must contain at least one mutable field');
        }
        checkNoSecrets(next.content, next.metadata);
        next.updatedAt = this._nowIso();
        const apply = (row) => ({ ...row, ...next });
        if (typeof this.store.casUpdate !== 'function') {
            throw memoryError(500, 'MEMORY_INVALID', 'store does not support CAS');
        }
        // Memory-backed store path: mutate via callback.
        if (this.store instanceof MemoryMemoryStore) {
            const updated = await this.store.casUpdate(owner, memoryId, ev, apply);
            if (!updated) throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
            return publicView(updated);
        }
        // DB-backed store path: field-based CAS.
        const updated = await this.store.casUpdate(owner, memoryId, ev, next);
        if (!updated) throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
        return publicView(updated);
    }

    async archiveMemory(ownerId, memoryId, options = {}) {
        const owner = checkOwner(ownerId);
        checkMemoryId(memoryId);
        const existing = await this.store.find(owner, memoryId);
        if (!existing) throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
        if (existing.status === 'deleted') throw memoryError(409, 'MEMORY_DELETED', 'memory has been deleted');
        if (existing.status === 'archived') return publicView(existing);
        const ev = options.expectedVersion === undefined ? existing.version : Number(options.expectedVersion);
        if (!Number.isInteger(ev)) throw memoryError(409, 'MEMORY_VERSION_CONFLICT', 'expectedVersion is required');
        const next = { ...existing, status: 'archived', updatedAt: this._nowIso() };
        if (this.store instanceof MemoryMemoryStore) {
            const updated = await this.store.casUpdate(owner, memoryId, ev, () => next);
            if (!updated) throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
            return publicView(updated);
        }
        const updated = await this.store.casUpdate(owner, memoryId, ev, next);
        if (!updated) throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
        return publicView(updated);
    }

    async deleteMemory(ownerId, memoryId, options = {}) {
        const owner = checkOwner(ownerId);
        checkMemoryId(memoryId);
        const existing = await this.store.find(owner, memoryId);
        if (!existing) throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
        if (existing.status === 'deleted') throw memoryError(409, 'MEMORY_DELETED', 'memory has been deleted');
        const ev = options.expectedVersion === undefined ? existing.version : Number(options.expectedVersion);
        if (!Number.isInteger(ev)) throw memoryError(409, 'MEMORY_VERSION_CONFLICT', 'expectedVersion is required');
        const next = { ...existing, status: 'deleted', updatedAt: this._nowIso() };
        if (this.store instanceof MemoryMemoryStore) {
            const updated = await this.store.casUpdate(owner, memoryId, ev, () => next);
            if (!updated) throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
            return { memoryId: updated.memoryId, status: updated.status, version: updated.version };
        }
        const updated = await this.store.casUpdate(owner, memoryId, ev, next);
        if (!updated) throw memoryError(404, 'MEMORY_NOT_FOUND', 'memory not found');
        return { memoryId: updated.memoryId, status: updated.status, version: updated.version };
    }

    // Explicit primitive for persisting task context as a memory. The caller
    // passes the server-side task object (never client claims); ownership and
    // scope are inherited from it. No automatic per-task extraction happens
    // anywhere — this must be called deliberately.
    async createMemoryFromTaskContext(task, input = {}) {
        if (!task || typeof task !== 'object') {
            throw memoryError(400, 'MEMORY_SCOPE_INVALID', 'task context is required');
        }
        const ownerId = checkOwner(task.ownerId);
        return this.createMemory({
            ownerId,
            workspaceId: task.workspaceId || null,
            conversationId: task.conversationId || null,
            taskId: task.taskId || null,
            type: input.type,
            content: input.content,
            metadata: { ...(input.metadata || {}), source: 'task', createdBy: 'explicit' },
            importance: input.importance
        });
    }
}

function resetSharedMemoryForTests() {
    MemoryService.resetSharedMemoryForTests();
}

module.exports = {
    MemoryService,
    MemoryMemoryStore,
    DbMemoryStore,
    resetSharedMemoryForTests,
    TYPES,
    STATUSES,
    SCOPES,
    CONTENT_MAX,
    LIST_MAX_LIMIT
};
