/**
 * P10 Computer Use repositories (SQLite).
 *
 * All P10 SQL lives here. Services enforce policy (permissions, allow-lists,
 * path containment); repositories never spawn a driver, never read a file and
 * never decide whether an action is allowed.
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

class ComputerSessionRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            sessionId: row.session_id,
            ownerId: row.owner_id,
            taskId: row.task_id,
            runId: row.run_id,
            workerId: row.worker_id,
            driver: row.driver,
            driverKind: row.driver_kind,
            status: row.status,
            scope: safeJson(row.scope_json, {}),
            plan: safeJson(row.plan_json, []),
            nextIndex: row.next_index,
            maxSteps: row.max_steps,
            killSwitch: !!row.kill_switch,
            streamId: row.stream_id,
            lastError: row.last_error,
            version: row.version,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            startedAt: row.started_at,
            endedAt: row.ended_at
        };
    }

    create({ id = null, ownerId, taskId, runId = null, workerId, driver, driverKind, scope = {}, plan = [], maxSteps = 40 }) {
        const sessionId = id || newId('csess');
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO computer_sessions
              (session_id, owner_id, task_id, run_id, worker_id, driver, driver_kind, status,
               scope_json, plan_json, next_index, max_steps, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, 0, ?, ?, ?)
        `).run(sessionId, ownerId, taskId, runId, workerId, driver, driverKind,
            JSON.stringify(scope || {}), JSON.stringify(plan || []), maxSteps, now, now);
        return this.get(sessionId);
    }

    get(sessionId) {
        return this._map(this._db().prepare('SELECT * FROM computer_sessions WHERE session_id = ?').get(sessionId));
    }

    getOwned(sessionId, ownerId) {
        const row = this.get(sessionId);
        return row && row.ownerId === ownerId ? row : null;
    }

    list(ownerId, { status = null, limit = 30 } = {}) {
        const rows = status
            ? this._db().prepare('SELECT * FROM computer_sessions WHERE owner_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?').all(ownerId, status, limit)
            : this._db().prepare('SELECT * FROM computer_sessions WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?').all(ownerId, limit);
        return rows.map((row) => this._map(row));
    }

    updateStatus(sessionId, status, { lastError = null, streamId = null, nextIndex = null } = {}) {
        const now = nowIso();
        const current = this.get(sessionId);
        if (!current) return null;
        const startedAt = current.startedAt || (status === 'running' ? now : null);
        const terminal = ['completed', 'failed', 'cancelled'].includes(status);
        const endedAt = terminal ? (current.endedAt || now) : null;
        this._db().prepare(`
            UPDATE computer_sessions
               SET status = ?, last_error = COALESCE(?, last_error),
                   stream_id = COALESCE(?, stream_id),
                   next_index = COALESCE(?, next_index),
                   started_at = COALESCE(?, started_at),
                   ended_at = COALESCE(?, ended_at),
                   version = version + 1,
                   updated_at = ?
             WHERE session_id = ?
        `).run(status, lastError, streamId, nextIndex, startedAt, endedAt, now, sessionId);
        return this.get(sessionId);
    }

    setNextIndex(sessionId, nextIndex) {
        this._db().prepare('UPDATE computer_sessions SET next_index = ?, updated_at = ? WHERE session_id = ?')
            .run(nextIndex, nowIso(), sessionId);
        return this.get(sessionId);
    }

    setStream(sessionId, streamId) {
        this._db().prepare('UPDATE computer_sessions SET stream_id = ?, updated_at = ? WHERE session_id = ?')
            .run(streamId, nowIso(), sessionId);
        return this.get(sessionId);
    }

    markKillSwitch(sessionId) {
        this._db().prepare('UPDATE computer_sessions SET kill_switch = 1, updated_at = ? WHERE session_id = ?')
            .run(nowIso(), sessionId);
        return this.get(sessionId);
    }

    /** Sessions that still hold a driver handle (sandbox concurrency budget). */
    countActive(ownerId) {
        return this._db().prepare(`
            SELECT COUNT(*) AS c FROM computer_sessions
             WHERE owner_id = ? AND status IN ('created', 'running', 'paused', 'awaiting_approval')
        `).get(ownerId).c;
    }

    /**
     * Fail sessions that outlived their deadline. Only rows still in a live
     * state are touched, and a checkpoint is left as-is so recovery rules apply.
     */
    markStale(ownerId, { beforeIso, reason = 'COMPUTER_SESSION_TIMEOUT' } = {}) {
        const now = nowIso();
        const res = this._db().prepare(`
            UPDATE computer_sessions
               SET status = 'failed', last_error = ?, ended_at = ?,
                   version = version + 1, updated_at = ?
             WHERE owner_id = ?
               AND status IN ('created', 'running', 'paused', 'awaiting_approval')
               AND COALESCE(started_at, created_at) < ?
        `).run(reason, now, now, ownerId, beforeIso);
        return res.changes || 0;
    }
}

class ComputerActionRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            actionId: row.action_id,
            sessionId: row.session_id,
            ownerId: row.owner_id,
            seq: row.seq,
            type: row.action_type,
            risk: row.risk,
            target: row.target,
            args: safeJson(row.args_json, {}),
            expect: safeJson(row.expect_json, {}),
            status: row.status,
            approvalRequestId: row.approval_request_id,
            approvalFingerprint: row.approval_fingerprint,
            consumedAt: row.consumed_at,
            errorCode: row.error_code,
            durationMs: row.duration_ms,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            startedAt: row.started_at,
            completedAt: row.completed_at
        };
    }

    create({ sessionId, ownerId, seq, type, risk, target = null, args = {}, expect = {}, status = 'planned' }) {
        const actionId = newId('cact');
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO computer_actions
              (action_id, session_id, owner_id, seq, action_type, risk, target, args_json, expect_json,
               status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(actionId, sessionId, ownerId, seq, type, risk, target,
            JSON.stringify(args || {}), JSON.stringify(expect || {}), status, now, now);
        return this.get(actionId);
    }

    get(actionId) {
        return this._map(this._db().prepare('SELECT * FROM computer_actions WHERE action_id = ?').get(actionId));
    }

    getOwned(actionId, ownerId) {
        const row = this.get(actionId);
        return row && row.ownerId === ownerId ? row : null;
    }

    listForSession(sessionId) {
        return this._db().prepare('SELECT * FROM computer_actions WHERE session_id = ? ORDER BY seq ASC')
            .all(sessionId).map((row) => this._map(row));
    }

    bySeq(sessionId, seq) {
        return this._map(this._db().prepare('SELECT * FROM computer_actions WHERE session_id = ? AND seq = ?').get(sessionId, seq));
    }

    markStarted(actionId) {
        const now = nowIso();
        this._db().prepare("UPDATE computer_actions SET status = 'running', started_at = ?, updated_at = ? WHERE action_id = ?")
            .run(now, now, actionId);
        return this.get(actionId);
    }

    markCompleted(actionId, { durationMs = null } = {}) {
        const now = nowIso();
        this._db().prepare("UPDATE computer_actions SET status = 'completed', duration_ms = ?, completed_at = ?, error_code = NULL, updated_at = ? WHERE action_id = ?")
            .run(durationMs, now, now, actionId);
        return this.get(actionId);
    }

    markFailed(actionId, { errorCode = 'COMPUTER_ACTION_FAILED', durationMs = null } = {}) {
        const now = nowIso();
        this._db().prepare("UPDATE computer_actions SET status = 'failed', error_code = ?, duration_ms = ?, completed_at = ?, updated_at = ? WHERE action_id = ?")
            .run(errorCode, durationMs, now, now, actionId);
        return this.get(actionId);
    }

    markAwaitingApproval(actionId, { requestId, fingerprint, risk }) {
        const now = nowIso();
        this._db().prepare(`
            UPDATE computer_actions
               SET status = 'awaiting_approval', approval_request_id = ?, approval_fingerprint = ?,
                   risk = COALESCE(?, risk), updated_at = ?
             WHERE action_id = ?
        `).run(requestId, fingerprint, risk || null, now, actionId);
        return this.get(actionId);
    }

    markDenied(actionId, { errorCode = 'COMPUTER_ACTION_DENIED' } = {}) {
        const now = nowIso();
        this._db().prepare("UPDATE computer_actions SET status = 'denied', error_code = ?, completed_at = ?, updated_at = ? WHERE action_id = ?")
            .run(errorCode, now, now, actionId);
        return this.get(actionId);
    }

    /**
     * Single-use approval consumption: only an awaiting action with the matching
     * fingerprint and no consumed_at may transition. Returns true on success,
     * false when the approval was replayed or applied to a different action.
     */
    consumeApproval(actionId, fingerprint) {
        const now = nowIso();
        const res = this._db().prepare(`
            UPDATE computer_actions
               SET status = 'approved', consumed_at = ?, updated_at = ?
             WHERE action_id = ? AND status = 'awaiting_approval'
               AND approval_fingerprint = ? AND consumed_at IS NULL
        `).run(now, now, actionId, fingerprint);
        return res.changes === 1;
    }
}

class ComputerCheckpointRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            checkpointId: row.checkpoint_id,
            sessionId: row.session_id,
            ownerId: row.owner_id,
            nextIndex: row.next_index,
            completedSeq: row.completed_seq,
            resumable: !!row.resumable,
            state: safeJson(row.state_json, {}),
            createdAt: row.created_at
        };
    }

    create({ sessionId, ownerId, nextIndex, completedSeq = null, resumable = true, state = {} }) {
        this._db().prepare(`
            INSERT INTO computer_checkpoints (session_id, owner_id, next_index, completed_seq, resumable, state_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(sessionId, ownerId, nextIndex, completedSeq, resumable ? 1 : 0, JSON.stringify(state || {}), nowIso());
        return this.latest(sessionId);
    }

    latest(sessionId) {
        return this._map(this._db().prepare('SELECT * FROM computer_checkpoints WHERE session_id = ? ORDER BY checkpoint_id DESC LIMIT 1').get(sessionId));
    }

    list(sessionId, { limit = 20 } = {}) {
        return this._db().prepare('SELECT * FROM computer_checkpoints WHERE session_id = ? ORDER BY checkpoint_id DESC LIMIT ?')
            .all(sessionId, limit).map((row) => this._map(row));
    }
}

class ComputerArtifactRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            artifactId: row.artifact_id,
            ownerId: row.owner_id,
            sessionId: row.session_id,
            actionId: row.action_id,
            kind: row.kind,
            relPath: row.rel_path,
            sha256: row.sha256,
            bytes: row.bytes,
            contentType: row.content_type,
            source: row.source,
            createdAt: row.created_at
        };
    }

    create({ ownerId, sessionId = null, actionId = null, kind, relPath, sha256, bytes, contentType = null, source = null }) {
        const artifactId = newId('cart');
        this._db().prepare(`
            INSERT INTO computer_artifacts
              (artifact_id, owner_id, session_id, action_id, kind, rel_path, sha256, bytes, content_type, source, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(artifactId, ownerId, sessionId, actionId, kind, relPath, sha256, bytes, contentType, source, nowIso());
        return this.get(artifactId);
    }

    get(artifactId) {
        return this._map(this._db().prepare('SELECT * FROM computer_artifacts WHERE artifact_id = ?').get(artifactId));
    }

    getOwned(artifactId, ownerId) {
        const row = this.get(artifactId);
        return row && row.ownerId === ownerId ? row : null;
    }

    listForSession(sessionId) {
        return this._db().prepare('SELECT * FROM computer_artifacts WHERE session_id = ? ORDER BY created_at ASC')
            .all(sessionId).map((row) => this._map(row));
    }

    /** Total bytes recorded for one session (artifact budget). */
    bytesForSession(sessionId) {
        return this._db().prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM computer_artifacts WHERE session_id = ?')
            .get(sessionId).total;
    }
}

class ComputerKillSwitchRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    get(ownerId) {
        const row = this._db().prepare('SELECT * FROM computer_kill_switches WHERE owner_id = ?').get(ownerId);
        if (!row) return { ownerId, engaged: false, reason: null, engagedBy: null, engagedAt: null, updatedAt: null };
        return {
            ownerId: row.owner_id,
            engaged: !!row.engaged,
            reason: row.reason,
            engagedBy: row.engaged_by,
            engagedAt: row.engaged_at,
            updatedAt: row.updated_at
        };
    }

    set({ ownerId, engaged, reason = null, engagedBy = null }) {
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO computer_kill_switches (owner_id, engaged, reason, engaged_by, engaged_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(owner_id) DO UPDATE SET
              engaged = excluded.engaged,
              reason = excluded.reason,
              engaged_by = excluded.engaged_by,
              engaged_at = excluded.engaged_at,
              updated_at = excluded.updated_at
        `).run(ownerId, engaged ? 1 : 0, reason, engagedBy, engaged ? now : null, now);
        return this.get(ownerId);
    }
}

function p10RepositoriesFor(db) {
    return {
        computerSessions: new ComputerSessionRepository(db),
        computerActions: new ComputerActionRepository(db),
        computerCheckpoints: new ComputerCheckpointRepository(db),
        computerArtifacts: new ComputerArtifactRepository(db),
        computerKillSwitches: new ComputerKillSwitchRepository(db)
    };
}

module.exports = {
    p10RepositoriesFor,
    ComputerSessionRepository,
    ComputerActionRepository,
    ComputerCheckpointRepository,
    ComputerArtifactRepository,
    ComputerKillSwitchRepository
};
