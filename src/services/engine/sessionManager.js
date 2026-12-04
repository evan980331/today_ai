/**
 * Today AI P2 Session Manager
 *
 * A Session is a *connection* to work, not the work itself. This manager owns
 * the real lifecycle (create → active → paused/interrupted → completed/failed),
 * the Session↔TaskRun relation, the context budget and snapshots.
 *
 * Why a budget: a session that simply keeps appending transcript and tool
 * output eventually cannot continue the task. Instead of silently growing, the
 * session records usage, and `rollover()` writes a bounded snapshot and opens a
 * NEW session whose `parent_session_id` points at the old one. The Task, its
 * runs, checkpoints and artifacts stay untouched — only the connection is
 * replaced.
 *
 * Provider-neutral by design: the token limit is a parameter (0 = unknown), so
 * no model, vendor or GPU is hardcoded here.
 */

const { validationError, notFoundError, conflictError, asPersistenceError } = require('../domainErrors');
const { withUnitOfWork, appendEventAndOutbox } = require('../../db/sqliteUnitOfWork');
const {
    assertSessionTransition,
    sessionIsTerminal
} = require('./taskStateMachine');

const DEFAULT_ROLLOVER_RATIO = 0.85;

class SessionManager {
    constructor({ db = null } = {}) {
        this.db = db;
    }

    static default() {
        return new SessionManager();
    }

    _uow(fn) {
        try {
            return withUnitOfWork(fn, { db: this.db });
        } catch (err) {
            throw asPersistenceError(err, 'session operation');
        }
    }

    _requireSession(repos, sessionId) {
        if (!sessionId || typeof sessionId !== 'string') {
            throw validationError('sessionId is required');
        }
        const session = repos.engine.sessionLifecycle.getById(sessionId);
        if (!session) throw notFoundError(`session ${sessionId} does not exist`);
        return session;
    }

    _transition(session, target, { reason = null, taskId = null, eventType = null, payload = {} } = {}) {
        const from = session.status;
        assertSessionTransition(from, target);
        const out = this._uow((repos) => {
            const updated = repos.engine.sessionLifecycle.transition(session.sessionId, target, {
                expectedStatuses: [from],
                reason
            });
            if (!updated) throw conflictError(`session ${session.sessionId} changed during ${from} → ${target}`);
            if (taskId) {
                appendEventAndOutbox(repos, {
                    taskId,
                    eventType: eventType || `session_${target}`,
                    entityType: 'session',
                    entityId: session.sessionId,
                    payload: { sessionId: session.sessionId, from, to: target, reason, ...payload },
                    operation: 'UPDATE',
                    ordinal: repos.events.countByTaskAndType(taskId, eventType || `session_${target}`)
                });
            }
            return updated;
        });
        return out;
    }

    /** Create a session in `created` (not yet connected to a runtime). */
    create({ projectId, workspaceId = null, parentSessionId = null, contextLimitTokens = 0 } = {}) {
        if (!projectId) throw validationError('projectId is required to create a session');
        if (parentSessionId) {
            const parent = this._uow((repos) => repos.engine.sessionLifecycle.getById(parentSessionId));
            if (!parent) throw notFoundError(`parent session ${parentSessionId} does not exist`);
        }
        return this._uow((repos) => repos.engine.sessionLifecycle.create({
            projectId,
            workspaceId,
            parentSessionId,
            contextLimitTokens,
            status: 'created'
        }));
    }

    start(sessionId, { taskId = null } = {}) {
        const session = this._uow((repos) => this._requireSession(repos, sessionId));
        if (session.status === 'active') return session;
        return this._transition(session, 'active', { taskId, eventType: 'session_started' });
    }

    pause(sessionId, { reason = 'paused_by_operator', taskId = null } = {}) {
        const session = this._uow((repos) => this._requireSession(repos, sessionId));
        return this._transition(session, 'paused', { reason, taskId });
    }

    /** Unexpected end (process death, lost worker). Not a failure of the work. */
    interrupt(sessionId, { reason = 'interrupted', taskId = null } = {}) {
        const session = this._uow((repos) => this._requireSession(repos, sessionId));
        if (sessionIsTerminal(session.status)) return session;
        return this._transition(session, 'interrupted', { reason, taskId });
    }

    resume(sessionId, { taskId = null } = {}) {
        const session = this._uow((repos) => this._requireSession(repos, sessionId));
        if (session.status === 'active') return session;
        return this._transition(session, 'active', { taskId, eventType: 'session_resumed' });
    }

    complete(sessionId, { reason = 'task_finished', taskId = null } = {}) {
        const session = this._uow((repos) => this._requireSession(repos, sessionId));
        if (sessionIsTerminal(session.status)) return session;
        return this._transition(session, 'completed', { reason, taskId });
    }

    fail(sessionId, { reason = 'session_failed', taskId = null } = {}) {
        const session = this._uow((repos) => this._requireSession(repos, sessionId));
        if (sessionIsTerminal(session.status)) return session;
        return this._transition(session, 'failed', { reason, taskId });
    }

    cancel(sessionId, { reason = 'cancelled', taskId = null } = {}) {
        const session = this._uow((repos) => this._requireSession(repos, sessionId));
        if (sessionIsTerminal(session.status)) return session;
        return this._transition(session, 'cancelled', { reason, taskId });
    }

    expire(sessionId, { reason = 'session_expired', taskId = null } = {}) {
        const session = this._uow((repos) => this._requireSession(repos, sessionId));
        if (sessionIsTerminal(session.status)) return session;
        return this._transition(session, 'expired', { reason, taskId });
    }

    /**
     * Destroy = end the connection while keeping the audit trail. Rows are never
     * deleted: runs, checkpoints and snapshots must survive the session.
     */
    destroy(sessionId, { reason = 'session_destroyed', taskId = null } = {}) {
        return this.expire(sessionId, { reason, taskId });
    }

    attachRun(sessionId, runId, relationshipType = 'attached') {
        return this._uow((repos) => {
            this._requireSession(repos, sessionId);
            repos.sessions.attachRun(sessionId, runId, relationshipType);
            return repos.sessions.getSessionsForRun(runId);
        });
    }

    recordUsage(sessionId, tokens, { limit = null, taskId = null } = {}) {
        const amount = Number(tokens);
        if (!Number.isFinite(amount) || amount < 0) throw validationError('tokens must be a non-negative number');
        return this._uow((repos) => {
            const session = this._requireSession(repos, sessionId);
            const used = session.contextUsedTokens + amount;
            const updated = repos.engine.sessionLifecycle.setContextUsage(sessionId, { used, limit });
            if (taskId) {
                appendEventAndOutbox(repos, {
                    taskId,
                    eventType: 'session_context_usage',
                    entityType: 'session',
                    entityId: sessionId,
                    payload: { sessionId, tokens: amount, used, limit: updated.contextLimitTokens },
                    operation: 'UPDATE',
                    ordinal: repos.events.countByTaskAndType(taskId, 'session_context_usage')
                });
            }
            return updated;
        });
    }

    /** Write a bounded snapshot; the bytes of artifacts stay outside SQLite. */
    createSnapshot({
        sessionId, taskId = null, runId = null, checkpointId = null, summary = {}, tokensUsed = null
    } = {}) {
        return this._uow((repos) => {
            const session = this._requireSession(repos, sessionId);
            const snap = repos.engine.snapshots.create({
                sessionId,
                taskId,
                runId,
                checkpointId,
                tokensUsed: tokensUsed === null ? session.contextUsedTokens : tokensUsed,
                summary
            });
            if (taskId) {
                appendEventAndOutbox(repos, {
                    taskId,
                    runId,
                    eventType: 'session_snapshot_created',
                    entityType: 'session',
                    entityId: sessionId,
                    payload: { snapshotId: snap.snapshotId, sessionId, checkpointId },
                    operation: 'INSERT',
                    ordinal: repos.events.countByTaskAndType(taskId, 'session_snapshot_created')
                });
            }
            return snap;
        });
    }

    latestSnapshot(taskId) {
        return this._uow((repos) => repos.engine.snapshots.getLatestForTask(taskId));
    }

    listSnapshots(sessionId) {
        return this._uow((repos) => repos.engine.snapshots.listBySession(sessionId));
    }

    /**
     * True when usage crossed the configured ratio. With no known limit (0) the
     * answer is always false: we never invent a model's context window.
     */
    needsRollover(sessionId, { ratio = DEFAULT_ROLLOVER_RATIO } = {}) {
        const session = this._uow((repos) => this._requireSession(repos, sessionId));
        if (!session.contextLimitTokens || session.contextLimitTokens <= 0) return false;
        return session.contextUsedTokens >= session.contextLimitTokens * ratio;
    }

    /**
     * Replace the connection, not the work: snapshot the current context, close
     * the old session and open a child session that points back at it.
     */
    rollover({
        sessionId, taskId = null, runId = null, checkpointId = null,
        summary = {}, contextLimitTokens = null, reason = 'context_rollover'
    } = {}) {
        return this._uow((repos) => {
            const session = this._requireSession(repos, sessionId);
            if (sessionIsTerminal(session.status)) {
                throw conflictError(`session ${sessionId} is ${session.status} and cannot be rolled over`);
            }
            const snap = repos.engine.snapshots.create({
                sessionId,
                taskId,
                runId,
                checkpointId,
                tokensUsed: session.contextUsedTokens,
                summary: { reason, ...summary }
            });
            const closed = repos.engine.sessionLifecycle.transition(sessionId, 'completed', {
                expectedStatuses: [session.status],
                reason
            });
            if (!closed) throw conflictError('session changed during rollover');
            const next = repos.engine.sessionLifecycle.create({
                projectId: session.projectId,
                workspaceId: session.workspaceId,
                parentSessionId: sessionId,
                contextLimitTokens: contextLimitTokens === null
                    ? session.contextLimitTokens
                    : contextLimitTokens,
                status: 'created'
            });
            if (taskId) {
                appendEventAndOutbox(repos, {
                    taskId,
                    runId,
                    eventType: 'session_rolled_over',
                    entityType: 'session',
                    entityId: next.sessionId,
                    payload: {
                        previousSessionId: sessionId,
                        sessionId: next.sessionId,
                        snapshotId: snap.snapshotId,
                        checkpointId,
                        reason
                    },
                    operation: 'INSERT',
                    ordinal: repos.events.countByTaskAndType(taskId, 'session_rolled_over')
                });
            }
            return { previous: closed, session: next, snapshot: snap };
        });
    }
}

module.exports = { SessionManager, DEFAULT_ROLLOVER_RATIO };
