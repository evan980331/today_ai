/**
 * P10 Computer Use session service.
 *
 * Owns the lifecycle of one operator session (created → running → paused /
 * awaiting_approval → completed / failed / cancelled). It is deliberately NOT a
 * second Task authority: the Task still belongs to the P2 execution engine, and
 * a session only records progress for that Task.
 *
 * Safety properties:
 * - every action goes through ComputerPermissionGuard → PermissionBroker;
 * - kill switch is checked before start, before every action and on resume;
 * - approvals are bound to an action fingerprint and consumed exactly once;
 * - driver calls have a hard timeout and a bounded retry count;
 * - a crash leaves a checkpoint; resumable is false when state is lost.
 */
const crypto = require('crypto');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { p10RepositoriesFor } = require('../../db/p10Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { CanonicalEventStream } = require('../events/canonicalEventStream');
const { compilePlan, scopeOf } = require('./planner');
const { ComputerPermissionGuard } = require('./permissionGuard');
const { ComputerKillSwitch } = require('./killSwitch');
const { ComputerArtifactStore } = require('./artifactStore');
const { ComputerDriverRegistry, createDefaultComputerDriverRegistry } = require('./driverRegistry');
const { ComputerSessionSandbox } = require('./sessionSandbox');

const TERMINAL = ['completed', 'failed', 'cancelled'];
const DEFAULT_MAX_STEPS = 40;

function sessionError(code, message, status = 409) {
    return Object.assign(new Error(message), { status, code });
}

function withTimeout(promise, timeoutMs) {
    let timer = null;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({
            ok: false, code: 'COMPUTER_TIMEOUT', retryable: true, state: null, message: 'driver call timed out'
        }), Math.max(100, timeoutMs));
        if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function normalizeScope(scope = {}) {
    const domains = Array.isArray(scope.domains)
        ? scope.domains.filter((d) => typeof d === 'string' && d.length <= 253).slice(0, 50)
        : [];
    const uploadDirs = Array.isArray(scope.uploadDirs)
        ? scope.uploadDirs.filter((d) => typeof d === 'string' && d.length <= 1024).slice(0, 20)
        : [];
    return {
        domains,
        allowAllDomains: scope.allowAllDomains === true,
        uploadDirs,
        downloadDir: typeof scope.downloadDir === 'string' ? scope.downloadDir : null,
        approvalTtlMs: Number.isInteger(scope.approvalTtlMs) ? scope.approvalTtlMs : undefined
    };
}

class ComputerSessionService {
    constructor({
        db = null, events = null, drivers = null, guard = null, killSwitch = null,
        artifacts = null, logger = console, defaultTimeoutMs = 15000, maxRetries = 2,
        sandbox = null
    } = {}) {
        this.db = db;
        this.logger = logger;
        this.sandbox = sandbox || new ComputerSessionSandbox();
        this.events = events || new CanonicalEventStream({ db, logger });
        this.drivers = drivers || createDefaultComputerDriverRegistry();
        this.killSwitch = killSwitch || new ComputerKillSwitch({ db });
        this.guard = guard || new ComputerPermissionGuard({ db, killSwitch: this.killSwitch });
        this.artifacts = artifacts || new ComputerArtifactStore({ db, sandbox: this.sandbox });
        if (this.artifacts && !this.artifacts.sandbox) this.artifacts.sandbox = this.sandbox;
        this.defaultTimeoutMs = defaultTimeoutMs;
        this.maxRetries = Math.min(Math.max(Number.isInteger(maxRetries) ? maxRetries : 2, 0), 2);
    }

    _uow(fn) { return withUnitOfWork(fn, { db: this.db }); }
    _repos() { return p10RepositoriesFor(this.db || getSqliteDb()); }

    _emit(session, type, data = {}) {
        if (!session || !session.streamId) return null;
        try {
            return this.events.append({ streamId: session.streamId, type, data });
        } catch (err) {
            if (this.logger && this.logger.warn) this.logger.warn('[computer] event append failed:', err && err.message);
            return null;
        }
    }

    _streamFor(session) {
        if (session.streamId) return session.streamId;
        let stream = null;
        try { stream = this.events.latestForTask(session.taskId, session.ownerId); } catch { stream = null; }
        if (!stream) {
            stream = this.events.open({
                ownerId: session.ownerId, taskId: session.taskId,
                runId: session.runId, workerId: session.workerId
            });
        }
        this._repos().computerSessions.setStream(session.sessionId, stream.streamId);
        session.streamId = stream.streamId;
        return stream.streamId;
    }

    // ---------------------------------------------------------------- create / read

    create({ ownerId, taskId, workerId, driver = null, plan = [], runId = null, scope = {}, maxSteps = DEFAULT_MAX_STEPS } = {}) {
        if (!ownerId) throw sessionError('COMPUTER_OWNER_REQUIRED', 'ownerId is required', 401);
        if (!taskId) throw sessionError('COMPUTER_TASK_REQUIRED', 'taskId is required', 400);
        if (!workerId) throw sessionError('COMPUTER_WORKER_REQUIRED', 'workerId is required', 400);

        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, ownerId));
        if (!task) throw sessionError('COMPUTER_TASK_NOT_FOUND', 'task not found for this owner', 404);

        const registry = this.drivers;
        const driverName = driver || (plan && plan.driver) || 'fake_browser';
        const adapter = registry.get(driverName);
        const compiled = compilePlan(plan, { maxSteps });
        // Session sandbox: bounded concurrency and step budget before any row
        // (and therefore any driver handle) exists.
        this.sandbox.assertCanCreate({ activeSessions: this._repos().computerSessions.countActive(ownerId) });
        this.sandbox.assertStepBudget({ steps: compiled.actions.length });
        const effectiveScope = normalizeScope(scopeOf(plan, scope));

        const session = this._uow((repos) => {
            const created = repos.computerSessions.create({
                ownerId, taskId, runId, workerId,
                driver: driverName, driverKind: adapter.kind,
                scope: effectiveScope,
                plan: compiled.actions.map((action) => ({
                    type: action.type, target: action.target, risk: action.risk, args: action.args
                })),
                maxSteps: compiled.maxSteps
            });
            compiled.actions.forEach((action, index) => {
                repos.computerActions.create({
                    sessionId: created.sessionId, ownerId, seq: index,
                    type: action.type, risk: action.risk, target: action.target,
                    args: action.args, expect: action.expect
                });
            });
            return created;
        });
        this._streamFor(session);
        this._emit(session, 'computer.session.created', {
            sessionId: session.sessionId, driver: session.driver, driverKind: session.driverKind,
            steps: compiled.actions.length, taskId, workerId
        });
        return this.view(session.sessionId, ownerId);
    }

    list(ownerId, { status = null, limit = 30 } = {}) {
        if (!ownerId) throw sessionError('COMPUTER_OWNER_REQUIRED', 'ownerId is required', 401);
        return this._repos().computerSessions.list(ownerId, { status, limit });
    }

    _owned(sessionId, ownerId) {
        const session = this._repos().computerSessions.getOwned(sessionId, ownerId);
        if (!session) throw sessionError('COMPUTER_SESSION_NOT_FOUND', 'computer session not found', 404);
        return session;
    }

    view(sessionId, ownerId) {
        const session = this._owned(sessionId, ownerId);
        const actions = this._repos().computerActions.listForSession(sessionId);
        const checkpoint = this._repos().computerCheckpoints.latest(sessionId);
        const artifacts = this._repos().computerArtifacts.listForSession(sessionId);
        return {
            session,
            actions,
            artifacts,
            checkpoint,
            recoverable: !!checkpoint && checkpoint.resumable && !TERMINAL.includes(session.status),
            killSwitch: this.killSwitch.state(ownerId),
            sandbox: this.sandbox.describe()
        };
    }

    actions(sessionId, ownerId) {
        this._owned(sessionId, ownerId);
        return this._repos().computerActions.listForSession(sessionId);
    }

    // ---------------------------------------------------------------- lifecycle

    async start(sessionId, ownerId) {
        const session = this._owned(sessionId, ownerId);
        if (session.status !== 'created') {
            throw sessionError('COMPUTER_SESSION_STATE', `session is ${session.status}, cannot start`);
        }
        const killed = this.killSwitch.state(ownerId);
        if (killed.engaged) {
            this._repos().computerSessions.markKillSwitch(sessionId);
            this._repos().computerSessions.updateStatus(sessionId, 'failed', { lastError: killed.reason });
            this._emit(session, 'computer.session.failed', { reason: killed.reason, killSwitch: true });
            return { status: 'failed', reason: killed.reason, killSwitch: true };
        }
        this._streamFor(session);
        this._repos().computerSessions.updateStatus(sessionId, 'running');
        this._emit(session, 'computer.session.started', { sessionId, driver: session.driver });
        return this._runLoop(sessionId, ownerId);
    }

    paused(sessionId, ownerId) {
        return this._owned(sessionId, ownerId).status === 'paused';
    }

    pause(sessionId, ownerId, { reason = 'operator_pause' } = {}) {
        const session = this._owned(sessionId, ownerId);
        if (session.status !== 'running') throw sessionError('COMPUTER_SESSION_STATE', `session is ${session.status}, cannot pause`);
        this._repos().computerSessions.updateStatus(sessionId, 'paused', { lastError: reason });
        this._emit(session, 'computer.session.paused', { sessionId, reason });
        return this.view(sessionId, ownerId);
    }

    resume(sessionId, ownerId) {
        const session = this._owned(sessionId, ownerId);
        if (session.status !== 'paused') {
            throw sessionError('COMPUTER_SESSION_STATE', `session is ${session.status}, cannot resume`);
        }
        const killed = this.killSwitch.state(ownerId);
        if (killed.engaged) {
            this._repos().computerSessions.markKillSwitch(sessionId);
            this._repos().computerSessions.updateStatus(sessionId, 'failed', { lastError: killed.reason });
            this._emit(session, 'computer.session.failed', { reason: killed.reason, killSwitch: true });
            return { status: 'failed', reason: killed.reason, killSwitch: true };
        }
        this._repos().computerSessions.updateStatus(sessionId, 'running');
        this._emit(session, 'computer.session.resumed', { sessionId });
        return this._runLoop(sessionId, ownerId);
    }

    cancel(sessionId, ownerId, { reason = 'operator_cancel' } = {}) {
        const session = this._owned(sessionId, ownerId);
        if (TERMINAL.includes(session.status)) return this.view(sessionId, ownerId);
        this._repos().computerSessions.updateStatus(sessionId, 'cancelled', { lastError: reason });
        this._emit(session, 'computer.session.cancelled', { sessionId, reason });
        this._closeDriver(session);
        return this.view(sessionId, ownerId);
    }

    /**
     * Crash recovery: only a resumable checkpoint allows continuing. Replaying an
     * action whose driver state is gone is refused rather than guessed.
     */
    async recover(sessionId, ownerId) {
        const session = this._owned(sessionId, ownerId);
        const checkpoint = this._repos().computerCheckpoints.latest(sessionId);
        if (!checkpoint) return { recovered: false, code: 'COMPUTER_NO_CHECKPOINT' };
        if (session.status === 'completed' || session.status === 'cancelled') {
            return { recovered: false, code: 'COMPUTER_SESSION_TERMINAL', status: session.status };
        }
        if (!checkpoint.resumable) return { recovered: false, code: 'COMPUTER_STATE_LOST' };
        if (this.killSwitch.isEngaged(ownerId)) return { recovered: false, code: 'COMPUTER_KILL_SWITCH' };
        if (this.sandbox.expired(session)) return { recovered: false, code: 'COMPUTER_SESSION_TIMEOUT' };
        this._repos().computerSessions.setNextIndex(sessionId, checkpoint.nextIndex);
        this._repos().computerSessions.updateStatus(sessionId, 'running');
        this._emit(session, 'computer.session.resumed', { sessionId, recoveredFrom: checkpoint.checkpointId });
        return this._runLoop(sessionId, ownerId);
    }

    // ---------------------------------------------------------------- approvals

    approveAction(actionId, ownerId) {
        const action = this._repos().computerActions.getOwned(actionId, ownerId);
        if (!action) throw sessionError('COMPUTER_ACTION_NOT_FOUND', 'computer action not found', 404);
        if (action.status !== 'awaiting_approval') {
            throw sessionError('COMPUTER_ACTION_STATE', `action is ${action.status}, not awaiting approval`);
        }
        const verify = this.guard.verifyApproval({
            requestId: action.approvalRequestId, ownerId, fingerprint: action.approvalFingerprint
        });
        if (!verify.ok) {
            return { approved: false, code: verify.code, status: verify.status || null, action };
        }
        // Single-use consumption is a SQL CAS: a replayed approval changes nothing.
        const consumed = this._repos().computerActions.consumeApproval(actionId, action.approvalFingerprint);
        if (!consumed) return { approved: false, code: 'COMPUTER_APPROVAL_REPLAYED', action: this._repos().computerActions.get(actionId) };
        const session = this._repos().computerSessions.getOwned(action.sessionId, ownerId);
        this._repos().computerSessions.updateStatus(action.sessionId, 'running');
        this._emit(session, 'computer.action.approved', { actionId, sessionId: action.sessionId, risk: action.risk });
        return { approved: true, action: this._repos().computerActions.get(actionId), sessionId: action.sessionId };
    }

    /** Approve, then continue the same session. The caller awaits the result. */
    async approveAndContinue(actionId, ownerId) {
        const out = this.approveAction(actionId, ownerId);
        if (!out.approved) return out;
        return { ...out, result: await this._runLoop(out.sessionId, ownerId) };
    }

    denyAction(actionId, ownerId, { reason = 'operator_denied' } = {}) {
        const action = this._repos().computerActions.getOwned(actionId, ownerId);
        if (!action) throw sessionError('COMPUTER_ACTION_NOT_FOUND', 'computer action not found', 404);
        if (action.status !== 'awaiting_approval') {
            throw sessionError('COMPUTER_ACTION_STATE', `action is ${action.status}, not awaiting approval`);
        }
        const session = this._repos().computerSessions.getOwned(action.sessionId, ownerId);
        this._repos().computerActions.markDenied(actionId, { errorCode: 'COMPUTER_ACTION_DENIED' });
        this._repos().computerSessions.updateStatus(action.sessionId, 'failed', { lastError: 'COMPUTER_ACTION_DENIED' });
        this._emit(session, 'computer.action.denied', { actionId, sessionId: action.sessionId, reason });
        this._closeDriver(session);
        return this.view(action.sessionId, ownerId);
    }

    // ---------------------------------------------------------------- execution

    async _runLoop(sessionId, ownerId) {
        for (;;) {
            const session = this._repos().computerSessions.getOwned(sessionId, ownerId);
            if (!session) throw sessionError('COMPUTER_SESSION_NOT_FOUND', 'computer session not found', 404);
            if (TERMINAL.includes(session.status)) return this.view(sessionId, ownerId);
            if (session.status === 'paused' || session.status === 'awaiting_approval') return this.view(sessionId, ownerId);

            const killed = this.killSwitch.state(ownerId);
            if (killed.engaged) {
                this._repos().computerSessions.markKillSwitch(sessionId);
                this._repos().computerSessions.updateStatus(sessionId, 'failed', { lastError: killed.reason });
                this._emit(session, 'computer.session.failed', { reason: killed.reason, killSwitch: true });
                this._closeDriver(session);
                return this.view(sessionId, ownerId);
            }

            // Resource limits: a plan cannot run past the session deadline.
            if (this.sandbox.expired(session)) {
                this._repos().computerSessions.updateStatus(sessionId, 'failed', { lastError: 'COMPUTER_SESSION_TIMEOUT' });
                this._emit(session, 'computer.session.failed', { reason: 'COMPUTER_SESSION_TIMEOUT', sandbox: true });
                this._closeDriver(session);
                return this.view(sessionId, ownerId);
            }

            const actions = this._repos().computerActions.listForSession(sessionId);
            const next = actions.find((a) => a.status === 'planned' || a.status === 'approved');
            if (!next) {
                this._repos().computerSessions.updateStatus(sessionId, 'completed');
                this._repos().computerCheckpoints.create({
                    sessionId, ownerId, nextIndex: actions.length+0,
                    completedSeq: actions.length ? actions[actions.length - 1].seq : null,
                    resumable: false, state: { reason: 'all_actions_completed' }
                });
                this._emit(session, 'computer.session.completed', { sessionId, steps: actions.length });
                this._closeDriver(session);
                return this.view(sessionId, ownerId);
            }

            const outcome = await this._executeAction({ session, action: next, ownerId });
            if (outcome.status !== 'completed') return this.view(sessionId, ownerId);
            this._repos().computerSessions.setNextIndex(sessionId, next.seq + 1);
        }
    }

    _driverFor(session) {
        if (!this._driversBySession) this._driversBySession = new Map();
        let driver = this._driversBySession.get(session.sessionId);
        if (!driver) {
            // Each session gets its own driver instance and its own downloads
            // directory, so two sessions never share a browser or files.
            const downloadsPath = this.sandbox.tempDirectoryFor(session.sessionId);
            try { require('fs').mkdirSync(downloadsPath, { recursive: true, mode: 0o700 }); } catch { /* driver may not need it */ }
            driver = this.drivers.instanceFor(session.driver, { downloadsPath });
            this._driversBySession.set(session.sessionId, driver);
        }
        return driver;
    }

    /** Read-only view of a session's live driver state (never a raw handle). */
    driverState(sessionId, ownerId) {
        const session = this._owned(sessionId, ownerId);
        const driver = this._driverFor(session);
        return typeof driver.status === 'function' ? driver.status() : null;
    }

    _closeDriver(session) {
        try {
            const driver = this._driverFor(session);
            if (driver && typeof driver.close === 'function') driver.close();
        } catch { /* driver may already be gone */ }
        if (this._driversBySession) this._driversBySession.delete(session.sessionId);
        // Only the scoped temp directory is removed; saved artifacts stay.
        this.sandbox.cleanup(session.sessionId);
    }

    /**
     * Fail sessions that outlived their deadline (e.g. after a host crash).
     * A resumable checkpoint is left intact, so `recover()` still decides.
     */
    sweepStale(ownerId) {
        if (!ownerId) throw sessionError('COMPUTER_OWNER_REQUIRED', 'ownerId is required', 401);
        const beforeIso = new Date(this.sandbox.now() - this.sandbox.maxSessionMs).toISOString();
        const count = this._repos().computerSessions.markStale(ownerId, { beforeIso });
        return { failed: count, beforeIso };
    }

    async _executeAction({ session, action, ownerId }) {
        const args = action.args || {};
        const parsed = {
            type: action.type, kind: session.driverKind, target: action.target, risk: action.risk,
            args, expect: action.expect,
            retries: Number.isInteger(args.retries) ? args.retries : this.maxRetries,
            timeoutMs: Number.isInteger(args.timeoutMs) ? args.timeoutMs : this.defaultTimeoutMs
        };
        let decision;
        if (action.status === 'approved') {
            const verify = this.guard.verifyApproval({
                requestId: action.approvalRequestId, ownerId, fingerprint: action.approvalFingerprint
            });
            if (!verify.ok) {
                this._repos().computerActions.markFailed(action.actionId, { errorCode: verify.code });
                return this._fail(session, verify.code);
            }
            decision = { allowed: true, risk: action.risk, fingerprint: action.approvalFingerprint };
        } else {
            decision = await this.guard.authorize({
                ownerId, workerId: session.workerId, taskId: session.taskId, runId: session.runId,
                sessionId: session.sessionId, driver: session.driver, action: parsed, scope: session.scope
            });
        }

        if (!decision.allowed) {
            if (decision.pending) {
                this._repos().computerActions.markAwaitingApproval(action.actionId, {
                    requestId: decision.requestId, fingerprint: decision.fingerprint, risk: decision.risk
                });
                this._repos().computerSessions.updateStatus(session.sessionId, 'awaiting_approval');
                this._emit(session, 'computer.action.requested', {
                    sessionId: session.sessionId, actionId: action.actionId, seq: action.seq,
                    actionType: action.type, target: action.target, risk: decision.risk,
                    requestId: decision.requestId
                });
                return { status: 'awaiting_approval' };
            }
            this._repos().computerActions.markDenied(action.actionId, { errorCode: decision.code });
            this._emit(session, 'computer.action.failed', {
                sessionId: session.sessionId, actionId: action.actionId, code: decision.code, denied: true
            });
            return this._fail(session, decision.code);
        }

        return this._runWithRetries({ session, action, parsed, ownerId });
    }

    async _runWithRetries({ session, action, parsed, ownerId }) {
        const driver = this._driverFor(session);
        this._repos().computerActions.markStarted(action.actionId);
        this._emit(session, 'computer.action.started', {
            sessionId: session.sessionId, actionId: action.actionId, seq: action.seq,
            actionType: action.type, target: action.target, risk: action.risk
        });

        const started = Date.now();
        let out = null;
        const attempts = Math.min(Math.max(Number.isInteger(parsed.retries) ? parsed.retries : this.maxRetries, 0), this.maxRetries);
        for (let attempt = 0; attempt <= attempts; attempt += 1) {
            if (this.killSwitch.isEngaged(ownerId)) {
                out = { ok: false, code: 'COMPUTER_KILL_SWITCH', retryable: false, state: null };
                break;
            }
            try {
                out = await withTimeout(driver.execute(parsed), parsed.timeoutMs || this.defaultTimeoutMs);
            } catch (err) {
                out = {
                    ok: false,
                    code: (err && err.code) || 'COMPUTER_DRIVER_CRASHED',
                    retryable: true,
                    state: null,
                    message: (err && err.message) || 'driver crashed'
                };
            }
            if (out && out.ok) break;
            if (!out || out.retryable !== true || attempt === attempts) break;
        }
        const durationMs = Date.now() - started;

        if (out && out.ok) {
            const artifact = out.data && out.data.artifact;
            if (artifact && Buffer.isBuffer(artifact.buffer)) {
                try {
                    this.artifacts.save({
                        ownerId, sessionId: session.sessionId, actionId: action.actionId,
                        kind: action.type.includes('screenshot') ? 'screenshot' : 'download',
                        buffer: artifact.buffer, filename: artifact.filename, contentType: artifact.contentType,
                        source: `${session.driver}:${action.type}`
                    });
                } catch (err) {
                    this._repos().computerActions.markFailed(action.actionId, { errorCode: err.code || 'COMPUTER_ARTIFACT_FAILED', durationMs });
                    return this._fail(session, err.code || 'COMPUTER_ARTIFACT_FAILED');
                }
            }
            const expectation = this._checkExpectation(action.expect, out.state);
            if (!expectation.ok) {
                this._repos().computerActions.markFailed(action.actionId, { errorCode: expectation.code, durationMs });
                return this._fail(session, expectation.code);
            }
            this._repos().computerActions.markCompleted(action.actionId, { durationMs });
            this._repos().computerCheckpoints.create({
                sessionId: session.sessionId, ownerId, nextIndex: action.seq + 1,
                completedSeq: action.seq, resumable: true,
                state: { driver: session.driver, state: out.state || null }
            });
            this._emit(session, 'computer.action.completed', {
                sessionId: session.sessionId, actionId: action.actionId, seq: action.seq,
                actionType: action.type, durationMs
            });
            return { status: 'completed' };
        }

        const code = (out && out.code) || 'COMPUTER_ACTION_FAILED';
        this._repos().computerActions.markFailed(action.actionId, { errorCode: code, durationMs });
        this._repos().computerCheckpoints.create({
            sessionId: session.sessionId, ownerId, nextIndex: action.seq,
            completedSeq: action.seq - 1, resumable: code !== 'COMPUTER_STATE_LOST',
            state: { driver: session.driver, failedAction: action.actionId, code }
        });
        this._emit(session, 'computer.action.failed', {
            sessionId: session.sessionId, actionId: action.actionId, seq: action.seq, code
        });
        return this._fail(session, code);
    }

    _checkExpectation(expect = {}, state = {}) {
        if (!expect || typeof expect !== 'object') return { ok: true };
        const actual = state || {};
        if (expect.urlIncludes && typeof expect.urlIncludes === 'string') {
            if (!String(actual.url || '').includes(expect.urlIncludes)) {
                return { ok: false, code: 'COMPUTER_EXPECTATION_FAILED' };
            }
        }
        if (expect.titleIncludes && typeof expect.titleIncludes === 'string') {
            if (!String(actual.title || '').includes(expect.titleIncludes)) {
                return { ok: false, code: 'COMPUTER_EXPECTATION_FAILED' };
            }
        }
        if (expect.focusedIncludes && typeof expect.focusedIncludes === 'string') {
            if (!String(actual.focused || '').includes(expect.focusedIncludes)) {
                return { ok: false, code: 'COMPUTER_EXPECTATION_FAILED' };
            }
        }
        return { ok: true };
    }

    _fail(session, code) {
        this._repos().computerSessions.updateStatus(session.sessionId, 'failed', { lastError: code });
        this._emit(session, 'computer.session.failed', { sessionId: session.sessionId, reason: code });
        this._closeDriver(session);
        return { status: 'failed', code };
    }
}

module.exports = {
    ComputerSessionService,
    sessionError,
    normalizeScope,
    withTimeout,
    TERMINAL,
    DEFAULT_MAX_STEPS
};
