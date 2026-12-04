/**
 * P9 Ecosystem repositories (SQLite).
 *
 * All P9 SQL lives here. Services validate policy; repositories never spawn a
 * process, decrypt a credential or write outside the SQLite transaction.
 */
const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');

function nowIso() { return new Date().toISOString(); }
function newId(prefix) { return `${prefix}_${crypto.randomBytes(12).toString('hex')}`; }
function safeJson(value, fallback) {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(value);
        return parsed === null || parsed === undefined ? fallback : parsed;
    } catch { return fallback; }
}

class WorkerDriverRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            workerId: row.worker_id,
            ownerId: row.owner_id,
            kind: row.kind,
            driver: row.driver,
            command: row.command,
            args: safeJson(row.args_json, []),
            envKeys: safeJson(row.env_keys_json, []),
            config: safeJson(row.config_json, {}),
            status: row.status,
            lastError: row.last_error,
            lastCheckedAt: row.last_checked_at,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    upsert({ workerId, ownerId, kind = 'native', driver, command = null, args = [], envKeys = [], config = {} }) {
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO worker_driver_bindings
              (worker_id, owner_id, kind, driver, command, args_json, env_keys_json, config_json,
               status, last_error, last_checked_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unverified', NULL, NULL, ?, ?)
            ON CONFLICT(worker_id) DO UPDATE SET
              owner_id = excluded.owner_id,
              kind = excluded.kind,
              driver = excluded.driver,
              command = excluded.command,
              args_json = excluded.args_json,
              env_keys_json = excluded.env_keys_json,
              config_json = excluded.config_json,
              status = 'unverified',
              last_error = NULL,
              updated_at = excluded.updated_at
        `).run(workerId, ownerId, kind, driver, command,
            JSON.stringify(args || []), JSON.stringify(envKeys || []), JSON.stringify(config || {}), now, now);
        return this.get(workerId);
    }

    get(workerId) {
        return this._map(this._db().prepare('SELECT * FROM worker_driver_bindings WHERE worker_id = ?').get(workerId));
    }

    list(ownerId, { kind = null, limit = 100 } = {}) {
        const rows = kind
            ? this._db().prepare('SELECT * FROM worker_driver_bindings WHERE owner_id = ? AND kind = ? ORDER BY created_at DESC LIMIT ?').all(ownerId, kind, limit)
            : this._db().prepare('SELECT * FROM worker_driver_bindings WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?').all(ownerId, limit);
        return rows.map((row) => this._map(row));
    }

    remove(workerId) {
        return this._db().prepare('DELETE FROM worker_driver_bindings WHERE worker_id = ?').run(workerId).changes > 0;
    }

    setHealth({ workerId, status, errorCode = null, latencyMs = null, protocolVersion = null, agent = null }) {
        const now = nowIso();
        this._db().prepare(`
            UPDATE worker_driver_bindings
               SET status = ?, last_error = ?, last_checked_at = ?, updated_at = ?
             WHERE worker_id = ?
        `).run(status, errorCode, now, now, workerId);
        this._db().prepare(`
            INSERT INTO worker_driver_health (worker_id, status, latency_ms, protocol_version, agent_json, error_code, checked_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(workerId, status, latencyMs, protocolVersion, JSON.stringify(agent || {}), errorCode, now);
        return this.get(workerId);
    }

    health(workerId, { limit = 20 } = {}) {
        return this._db().prepare('SELECT * FROM worker_driver_health WHERE worker_id = ? ORDER BY checked_at DESC LIMIT ?')
            .all(workerId, limit)
            .map((row) => ({
                healthId: row.health_id,
                workerId: row.worker_id,
                status: row.status,
                latencyMs: row.latency_ms,
                protocolVersion: row.protocol_version,
                agent: safeJson(row.agent_json, {}),
                errorCode: row.error_code,
                checkedAt: row.checked_at
            }));
    }
}

class EventStreamRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    create({ ownerId, taskId, runId = null, workerId = null, dispatchId = null }) {
        const streamId = newId('stream');
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO event_streams (stream_id, owner_id, task_id, run_id, worker_id, dispatch_id, status, last_seq, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'open', 0, ?, ?)
        `).run(streamId, ownerId, taskId, runId, workerId, dispatchId, now, now);
        return this.get(streamId);
    }

    get(streamId) {
        const row = this._db().prepare('SELECT * FROM event_streams WHERE stream_id = ?').get(streamId);
        return row ? {
            streamId: row.stream_id,
            ownerId: row.owner_id,
            taskId: row.task_id,
            runId: row.run_id,
            workerId: row.worker_id,
            dispatchId: row.dispatch_id,
            status: row.status,
            lastSeq: row.last_seq,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        } : null;
    }

    getOwned(streamId, ownerId) {
        const stream = this.get(streamId);
        return stream && stream.ownerId === ownerId ? stream : null;
    }

    latestForTask(taskId, ownerId) {
        const row = this._db().prepare('SELECT * FROM event_streams WHERE task_id = ? AND owner_id = ? ORDER BY created_at DESC LIMIT 1').get(taskId, ownerId);
        return row ? this.get(row.stream_id) : null;
    }

    close(streamId) {
        const now = nowIso();
        this._db().prepare("UPDATE event_streams SET status = 'closed', updated_at = ? WHERE stream_id = ?").run(now, streamId);
        return this.get(streamId);
    }

    /** Must run inside one unit of work: reads last_seq, bumps it, appends. */
    append({ streamId, type, payload = {}, eventId = null }) {
        const stream = this.get(streamId);
        if (!stream) throw Object.assign(new Error('event stream not found'), { status: 404, code: 'EVENT_STREAM_NOT_FOUND' });
        if (stream.status !== 'open') throw Object.assign(new Error('event stream is closed'), { status: 409, code: 'EVENT_STREAM_CLOSED' });
        const seq = stream.lastSeq + 1;
        const now = nowIso();
        const id = eventId || newId('evt');
        this._db().prepare(`
            INSERT INTO canonical_events (event_id, stream_id, seq, type, task_id, run_id, worker_id, dispatch_id, payload_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, streamId, seq, type, stream.taskId, stream.runId, stream.workerId, stream.dispatchId, JSON.stringify(payload || {}), now);
        this._db().prepare('UPDATE event_streams SET last_seq = ?, updated_at = ? WHERE stream_id = ?').run(seq, now, streamId);
        return this.mapEvent(this._db().prepare('SELECT * FROM canonical_events WHERE event_id = ?').get(id));
    }

    mapEvent(row) {
        if (!row) return null;
        return {
            eventId: row.event_id,
            streamId: row.stream_id,
            seq: row.seq,
            type: row.type,
            taskId: row.task_id,
            runId: row.run_id,
            workerId: row.worker_id,
            dispatchId: row.dispatch_id,
            data: safeJson(row.payload_json, {}),
            createdAt: row.created_at
        };
    }

    list(streamId, { since = 0, limit = 1000 } = {}) {
        return this._db().prepare('SELECT * FROM canonical_events WHERE stream_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
            .all(streamId, since, limit)
            .map((row) => this.mapEvent(row));
    }

    count(streamId) {
        return this._db().prepare('SELECT COUNT(*) AS c FROM canonical_events WHERE stream_id = ?').get(streamId).c;
    }

    prune(streamId, keep = 1000) {
        return this._db().prepare(`
            DELETE FROM canonical_events
             WHERE stream_id = ? AND seq <= (
                SELECT COALESCE(MAX(seq), 0) - ? FROM canonical_events WHERE stream_id = ?
             )
        `).run(streamId, keep, streamId).changes;
    }
}

class PermissionRequestRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            requestId: row.request_id,
            ownerId: row.owner_id,
            taskId: row.task_id,
            runId: row.run_id,
            workerId: row.worker_id,
            serverId: row.server_id,
            toolName: row.tool_name,
            riskLevel: row.risk_level,
            status: row.status,
            reasonCode: row.reason_code,
            context: safeJson(row.context_json, {}),
            requestedAt: row.requested_at,
            expiresAt: row.expires_at,
            decidedAt: row.decided_at,
            decidedBy: row.decided_by
        };
    }

    create({ ownerId, taskId = null, runId = null, workerId, serverId = null, toolName, riskLevel, reasonCode = null, context = {}, ttlMs = 5 * 60 * 1000 }) {
        const id = newId('perm');
        const now = Date.now();
        this._db().prepare(`
            INSERT INTO permission_requests
              (request_id, owner_id, task_id, run_id, worker_id, server_id, tool_name, risk_level,
               status, reason_code, context_json, requested_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
        `).run(id, ownerId, taskId, runId, workerId, serverId, toolName, riskLevel,
            reasonCode, JSON.stringify(context || {}), new Date(now).toISOString(), new Date(now + ttlMs).toISOString());
        return this.get(id);
    }

    get(requestId) {
        return this._map(this._db().prepare('SELECT * FROM permission_requests WHERE request_id = ?').get(requestId));
    }

    getOwned(requestId, ownerId) {
        const row = this.get(requestId);
        return row && row.ownerId === ownerId ? row : null;
    }

    list(ownerId, { status = 'pending', limit = 50 } = {}) {
        const rows = status
            ? this._db().prepare('SELECT * FROM permission_requests WHERE owner_id = ? AND status = ? ORDER BY requested_at DESC LIMIT ?').all(ownerId, status, limit)
            : this._db().prepare('SELECT * FROM permission_requests WHERE owner_id = ? ORDER BY requested_at DESC LIMIT ?').all(ownerId, limit);
        return rows.map((row) => this._map(row));
    }

    decide(requestId, ownerId, { status, decidedBy = 'operator', reasonCode = null }) {
        if (!['approved', 'denied', 'cancelled'].includes(status)) {
            throw Object.assign(new Error('invalid permission decision'), { status: 400, code: 'PERMISSION_DECISION_INVALID' });
        }
        const current = this.getOwned(requestId, ownerId);
        if (!current) return null;
        if (current.status !== 'pending') return current;
        const now = nowIso();
        this._db().prepare(`
            UPDATE permission_requests SET status = ?, decided_at = ?, decided_by = ?, reason_code = COALESCE(?, reason_code)
             WHERE request_id = ? AND owner_id = ? AND status = 'pending'
        `).run(status, now, decidedBy, reasonCode, requestId, ownerId);
        return this.get(requestId);
    }

    expirePending(ownerId = null) {
        const now = nowIso();
        const sql = ownerId
            ? "UPDATE permission_requests SET status = 'expired', decided_at = ? WHERE owner_id = ? AND status = 'pending' AND expires_at <= ?"
            : "UPDATE permission_requests SET status = 'expired', decided_at = ? WHERE status = 'pending' AND expires_at <= ?";
        const args = ownerId ? [now, ownerId, now] : [now, now];
        return this._db().prepare(sql).run(...args).changes;
    }
}

class VoiceRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    getConfig(ownerId) {
        const row = this._db().prepare('SELECT * FROM voice_provider_configs WHERE owner_id = ?').get(ownerId);
        if (!row) return null;
        return {
            ownerId: row.owner_id,
            provider: row.provider,
            model: row.model,
            language: row.language,
            mode: row.mode,
            storeTranscript: !!row.store_transcript,
            enabled: !!row.enabled,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    upsertConfig({ ownerId, provider, model, language = null, mode = 'dictate', storeTranscript = false, enabled = true }) {
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO voice_provider_configs
              (owner_id, provider, model, language, mode, store_transcript, enabled, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(owner_id) DO UPDATE SET
              provider = excluded.provider,
              model = excluded.model,
              language = excluded.language,
              mode = excluded.mode,
              store_transcript = excluded.store_transcript,
              enabled = excluded.enabled,
              updated_at = excluded.updated_at
        `).run(ownerId, provider, model, language, mode, storeTranscript ? 1 : 0, enabled ? 1 : 0, now, now);
        return this.getConfig(ownerId);
    }

    getCredential(ownerId, provider) {
        return this._db().prepare('SELECT * FROM voice_credentials WHERE owner_id = ? AND provider = ?').get(ownerId, provider) || null;
    }

    upsertCredential({ ownerId, provider, encryptedValue, fingerprint }) {
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO voice_credentials (owner_id, provider, encrypted_value, fingerprint, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(owner_id, provider) DO UPDATE SET
              encrypted_value = excluded.encrypted_value,
              fingerprint = excluded.fingerprint,
              updated_at = excluded.updated_at
        `).run(ownerId, provider, encryptedValue, fingerprint, now);
        return { provider, fingerprint, updatedAt: now };
    }

    removeCredential(ownerId, provider) {
        return this._db().prepare('DELETE FROM voice_credentials WHERE owner_id = ? AND provider = ?').run(ownerId, provider).changes > 0;
    }

    createSession({ ownerId, provider, model = null, language = null, source = null }) {
        const id = newId('voice');
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO voice_sessions
              (voice_session_id, owner_id, provider, model, status, language, source, created_at)
            VALUES (?, ?, ?, ?, 'running', ?, ?, ?)
        `).run(id, ownerId, provider, model, language, source, now);
        return this.getSession(id);
    }

    getSession(id) {
        const row = this._db().prepare('SELECT * FROM voice_sessions WHERE voice_session_id = ?').get(id);
        if (!row) return null;
        return {
            voiceSessionId: row.voice_session_id,
            ownerId: row.owner_id,
            provider: row.provider,
            model: row.model,
            status: row.status,
            language: row.language,
            durationSeconds: row.duration_seconds,
            transcript: row.transcript,
            errorCode: row.error_code,
            source: row.source,
            createdAt: row.created_at,
            completedAt: row.completed_at
        };
    }

    finishSession(id, { status, transcript = null, language = null, durationSeconds = null, errorCode = null }) {
        const now = nowIso();
        this._db().prepare(`
            UPDATE voice_sessions
               SET status = ?, transcript = ?, language = COALESCE(?, language),
                   duration_seconds = ?, error_code = ?, completed_at = ?
             WHERE voice_session_id = ?
        `).run(status, transcript, language, durationSeconds, errorCode, now, id);
        return this.getSession(id);
    }

    listSessions(ownerId, { limit = 20 } = {}) {
        return this._db().prepare('SELECT * FROM voice_sessions WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?')
            .all(ownerId, limit)
            .map((row) => this.getSession(row.voice_session_id));
    }
}

class AcpSessionRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    create({ ownerId, workerId, taskId = null, runId = null }) {
        const id = newId('acp');
        this._db().prepare(`
            INSERT INTO acp_sessions (acp_session_id, owner_id, worker_id, task_id, run_id, status, created_at)
            VALUES (?, ?, ?, ?, ?, 'starting', ?)
        `).run(id, ownerId, workerId, taskId, runId, nowIso());
        return id;
    }

    activate(id, { remoteSessionId, protocolVersion = null, agentName = null, agentVersion = null }) {
        this._db().prepare(`
            UPDATE acp_sessions SET remote_session_id = ?, protocol_version = ?, agent_name = ?, agent_version = ?, status = 'active'
             WHERE acp_session_id = ?
        `).run(remoteSessionId, protocolVersion, agentName, agentVersion, id);
    }

    finish(id, status) {
        const safe = ['completed', 'failed', 'cancelled'].includes(status) ? status : 'failed';
        this._db().prepare('UPDATE acp_sessions SET status = ?, ended_at = ? WHERE acp_session_id = ?').run(safe, nowIso(), id);
    }
}

class RepoBootstrapRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    create({ ownerId, workspaceId, templateId, templateVersion, plan, planHash, files = [], ttlMs = 15 * 60 * 1000 }) {
        const id = newId('boot');
        const now = Date.now();
        const iso = new Date(now).toISOString();
        this._db().prepare(`
            INSERT INTO repo_bootstraps
              (bootstrap_id, owner_id, workspace_id, template_id, template_version, status, plan_json, plan_hash, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?)
        `).run(id, ownerId, workspaceId, templateId, templateVersion, JSON.stringify(plan || {}), planHash, iso, new Date(now + ttlMs).toISOString());
        const insertFile = this._db().prepare('INSERT INTO repo_bootstrap_files (bootstrap_id, path, sha256, content, action, created_at) VALUES (?, ?, ?, ?, ?, ?)');
        for (const file of files) insertFile.run(id, file.path, file.sha256, String(file.content || ''), file.action || 'create', iso);
        return this.get(id);
    }

    get(id) {
        const row = this._db().prepare('SELECT * FROM repo_bootstraps WHERE bootstrap_id = ?').get(id);
        if (!row) return null;
        return {
            bootstrapId: row.bootstrap_id,
            ownerId: row.owner_id,
            workspaceId: row.workspace_id,
            templateId: row.template_id,
            templateVersion: row.template_version,
            status: row.status,
            plan: safeJson(row.plan_json, {}),
            planHash: row.plan_hash,
            createdAt: row.created_at,
            appliedAt: row.applied_at,
            rolledBackAt: row.rolled_back_at,
            expiresAt: row.expires_at,
            files: this._db().prepare('SELECT path, sha256, content, action FROM repo_bootstrap_files WHERE bootstrap_id = ? ORDER BY path').all(id)
        };
    }

    getOwned(id, ownerId) {
        const row = this.get(id);
        return row && row.ownerId === ownerId ? row : null;
    }

    list(ownerId, { limit = 20 } = {}) {
        return this._db().prepare('SELECT bootstrap_id FROM repo_bootstraps WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?')
            .all(ownerId, limit).map((row) => this.get(row.bootstrap_id));
    }

    markApplied(id) {
        const now = nowIso();
        this._db().prepare("UPDATE repo_bootstraps SET status = 'applied', applied_at = ? WHERE bootstrap_id = ?").run(now, id);
        return this.get(id);
    }

    markRolledBack(id) {
        const now = nowIso();
        this._db().prepare("UPDATE repo_bootstraps SET status = 'rolled_back', rolled_back_at = ? WHERE bootstrap_id = ?").run(now, id);
        return this.get(id);
    }
}

class ProjectConfigRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    nextVersion(workspaceId) {
        const row = this._db().prepare('SELECT COALESCE(MAX(version), 0) AS v FROM project_configs WHERE workspace_id = ?').get(workspaceId);
        return Number(row.v) + 1;
    }

    save({ ownerId, workspaceId, config }) {
        const version = this.nextVersion(workspaceId);
        const id = newId('pcfg');
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO project_configs (config_id, owner_id, workspace_id, version, config_json, is_active, created_at)
            VALUES (?, ?, ?, ?, ?, 1, ?)
        `).run(id, ownerId, workspaceId, version, JSON.stringify(config), now);
        return this.active(workspaceId);
    }

    active(workspaceId) {
        const row = this._db().prepare('SELECT * FROM project_configs WHERE workspace_id = ? AND is_active = 1 ORDER BY version DESC LIMIT 1').get(workspaceId);
        if (!row) return null;
        return {
            configId: row.config_id,
            ownerId: row.owner_id,
            workspaceId: row.workspace_id,
            version: row.version,
            config: safeJson(row.config_json, {}),
            isActive: !!row.is_active,
            createdAt: row.created_at
        };
    }

    versions(workspaceId) {
        return this._db().prepare('SELECT * FROM project_configs WHERE workspace_id = ? ORDER BY version DESC').all(workspaceId)
            .map((row) => ({
                configId: row.config_id,
                workspaceId: row.workspace_id,
                version: row.version,
                config: safeJson(row.config_json, {}),
                isActive: !!row.is_active,
                createdAt: row.created_at
            }));
    }

    activate(workspaceId, version) {
        const row = this._db().prepare('SELECT * FROM project_configs WHERE workspace_id = ? AND version = ?').get(workspaceId, version);
        if (!row) return null;
        this._db().prepare('UPDATE project_configs SET is_active = 0 WHERE workspace_id = ?').run(workspaceId);
        this._db().prepare('UPDATE project_configs SET is_active = 1 WHERE workspace_id = ? AND version = ?').run(workspaceId, version);
        return this.active(workspaceId);
    }
}

class ExtensionPackageRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    save({ publisher, name, version, digest, signature = null, status, coreApi = null }) {
        const id = newId('extpkg');
        this._db().prepare(`
            INSERT INTO extension_packages
              (package_id, publisher, name, version, digest, signature, status, core_api, created_at, verified_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, publisher, name, version, digest, signature, status, coreApi, nowIso(), status === 'verified' ? nowIso() : null);
        return { packageId: id, publisher, name, version, digest, signature, status, coreApi };
    }

    list({ limit = 20 } = {}) {
        return this._db().prepare('SELECT * FROM extension_packages ORDER BY created_at DESC LIMIT ?').all(limit)
            .map((row) => ({
                packageId: row.package_id,
                publisher: row.publisher,
                name: row.name,
                version: row.version,
                digest: row.digest,
                status: row.status,
                coreApi: row.core_api,
                createdAt: row.created_at,
                verifiedAt: row.verified_at
            }));
    }
}

function p9RepositoriesFor(db) {
    return {
        workerDrivers: new WorkerDriverRepository(db),
        eventStreams: new EventStreamRepository(db),
        permissions: new PermissionRequestRepository(db),
        voice: new VoiceRepository(db),
        acpSessions: new AcpSessionRepository(db),
        bootstraps: new RepoBootstrapRepository(db),
        projectConfigs: new ProjectConfigRepository(db),
        extensionPackages: new ExtensionPackageRepository(db)
    };
}

module.exports = {
    p9RepositoriesFor,
    WorkerDriverRepository,
    EventStreamRepository,
    PermissionRequestRepository,
    VoiceRepository,
    AcpSessionRepository,
    RepoBootstrapRepository,
    ProjectConfigRepository,
    ExtensionPackageRepository
};
