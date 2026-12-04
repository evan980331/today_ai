/**
 * Today AI P2 Handoff Manager
 *
 * A handoff is the durable answer to "someone else must continue this work".
 * It carries a versioned package (goal, done, remaining, decisions, artifacts,
 * refs) plus the Task/Run/Session it came from, and it lives in SQLite so the
 * end of a worker process cannot erase it.
 *
 * Directions supported:
 *   orchestrator_to_worker  — initial dispatch brief
 *   worker_to_orchestrator  — result / blocker report
 *   worker_to_worker        — takeover after failure or task split
 *
 * The package never contains secrets, raw transcripts or artifact bytes: only
 * references (paths, hashes, ids) that the next session can open itself.
 */

const { validationError, notFoundError, conflictError, asPersistenceError } = require('../domainErrors');
const { withUnitOfWork, appendEventAndOutbox } = require('../../db/sqliteUnitOfWork');
const { normalizeCheckpointState, summarizeCheckpointForPrompt } = require('./checkpointState');
const { assertTaskTransition } = require('./taskStateMachine');

const PACKAGE_VERSION = 1;
const DIRECTIONS = ['orchestrator_to_worker', 'worker_to_orchestrator', 'worker_to_worker'];

function strArray(value, field, max = 100) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw validationError(`${field} must be an array`);
    if (value.length > max) throw validationError(`${field} exceeds ${max} entries`);
    return value.map((v) => {
        if (typeof v === 'string') return v.slice(0, 4000);
        if (v && typeof v === 'object') return JSON.parse(JSON.stringify(v));
        throw validationError(`${field} entries must be strings or objects`);
    });
}

/** Canonical handoff package. Unknown keys are dropped so consumers stay stable. */
function buildHandoffPackage(input = {}) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw validationError('handoff package must be an object');
    }
    const goal = input.taskGoal;
    if (typeof goal !== 'string' || !goal.trim()) {
        throw validationError('handoff package requires taskGoal');
    }
    const refs = input.refs && typeof input.refs === 'object' && !Array.isArray(input.refs) ? input.refs : {};
    return {
        packageVersion: PACKAGE_VERSION,
        taskGoal: goal.slice(0, 8000),
        subtaskGoal: typeof input.subtaskGoal === 'string' ? input.subtaskGoal.slice(0, 4000) : null,
        completedWork: strArray(input.completedWork, 'completedWork'),
        remainingWork: strArray(input.remainingWork, 'remainingWork'),
        decisions: strArray(input.decisions, 'decisions'),
        constraints: strArray(input.constraints, 'constraints'),
        changedFiles: strArray(input.changedFiles, 'changedFiles'),
        artifacts: strArray(input.artifacts, 'artifacts'),
        tests: strArray(input.tests, 'tests'),
        knownIssues: strArray(input.knownIssues, 'knownIssues'),
        nextSteps: strArray(input.nextSteps, 'nextSteps'),
        // P3.1: a handoff must carry the memory the next worker needs to reason
        // with, otherwise the new worker silently re-derives (or contradicts) it.
        memoryRefs: Array.isArray(input.memoryRefs)
            ? input.memoryRefs.filter(id => typeof id === 'string' && id).slice(0, 50)
            : [],
        contextTokens: Number.isInteger(input.contextTokens) ? input.contextTokens : 0,
        refs: {
            taskId: refs.taskId || null,
            runId: refs.runId || null,
            sessionId: refs.sessionId || null,
            checkpointId: refs.checkpointId || null,
            previousHandoffId: refs.previousHandoffId || null
        },
        createdAt: typeof input.createdAt === 'string' ? input.createdAt : new Date().toISOString()
    };
}

/**
 * Build a package from a checkpoint state + runtime outcome. This is what the
 * engine uses when a worker fails and another worker must take over.
 */
function buildPackageFromCheckpoint({
    taskGoal, subtaskGoal = null, checkpointState = null, summary = {}, tests = [],
    knownIssues = [], nextSteps = [], refs = {}, memoryRefs = [], contextTokens = 0
} = {}) {
    const state = checkpointState ? normalizeCheckpointState(checkpointState) : null;
    return buildHandoffPackage({
        taskGoal: taskGoal || (state && state.taskGoal) || 'Continue the task',
        subtaskGoal: subtaskGoal || (state && state.subtaskGoal) || null,
        completedWork: state ? state.completedWork : [],
        remainingWork: state ? state.remainingWork : [],
        decisions: state ? state.decisions : [],
        constraints: state ? state.constraints : [],
        changedFiles: state ? state.changedFiles : [],
        artifacts: state ? state.artifacts : [],
        tests,
        knownIssues,
        nextSteps: nextSteps.length ? nextSteps : (state ? state.nextSteps : []),
        memoryRefs: Array.isArray(memoryRefs) ? memoryRefs
            : (state && Array.isArray(state.memoryRefs) ? state.memoryRefs : []),
        contextTokens: Number.isInteger(contextTokens) && contextTokens >= 0
            ? contextTokens
            : (state && Number.isInteger(state.contextTokens) ? state.contextTokens : 0),
        refs,
        ...summary
    });
}

class HandoffManager {
    constructor({ db = null } = {}) {
        this.db = db;
    }

    static default() {
        return new HandoffManager();
    }

    _uow(fn) {
        try {
            return withUnitOfWork(fn, { db: this.db });
        } catch (err) {
            throw asPersistenceError(err, 'handoff operation');
        }
    }

    /**
     * Persist a handoff and move the Task to `handoff` in the same transaction.
     * A Task already in `handoff` may receive an additional package (task split).
     */
    create({
        taskId, runId = null, sessionId = null, fromWorkerId, toWorkerId = null,
        direction = 'worker_to_worker', reason = null, packageData, moveTask = true
    } = {}) {
        if (!taskId) throw validationError('taskId is required for a handoff');
        if (!fromWorkerId) throw validationError('fromWorkerId is required for a handoff');
        if (!DIRECTIONS.includes(direction)) {
            throw validationError(`direction must be one of: ${DIRECTIONS.join(', ')}`);
        }
        const pkg = buildHandoffPackage({ ...packageData, refs: { taskId, runId, sessionId, ...(packageData && packageData.refs) } });

        return this._uow((repos) => {
            const task = repos.tasks.getById(taskId);
            if (!task) throw notFoundError(`task ${taskId} does not exist`);
            if (!repos.engine) throw new Error('engine repositories are not available');

            const created = repos.engine.handoffs.create({
                taskId,
                runId,
                sessionId,
                fromWorkerId,
                toWorkerId,
                direction,
                reason,
                packageData: pkg
            });

            if (moveTask) {
                assertTaskTransition(task.status, 'handoff');
                const moved = repos.tasks.updateCas({
                    taskId,
                    ownerId: task.ownerId,
                    expected: { expectedStatus: task.status },
                    patch: { status: 'handoff' }
                });
                if (moved.missing || moved.conflict) {
                    throw conflictError('task changed while creating the handoff');
                }
            }

            appendEventAndOutbox(repos, {
                taskId,
                runId,
                eventType: 'handoff_created',
                entityType: 'handoff',
                entityId: created.handoffId,
                payload: {
                    handoffId: created.handoffId,
                    direction,
                    fromWorkerId,
                    toWorkerId,
                    sessionId,
                    remainingWork: pkg.remainingWork.length
                },
                operation: 'INSERT',
                ordinal: repos.events.countByTaskAndType(taskId, 'handoff_created')
            });

            return created;
        });
    }

    getById(handoffId) {
        return this._uow((repos) => repos.engine.handoffs.getById(handoffId));
    }

    listByTask(taskId) {
        return this._uow((repos) => repos.engine.handoffs.listByTask(taskId));
    }

    listPendingForWorker(workerId) {
        return this._uow((repos) => {
            const all = repos.engine.handoffs.listByStatus('pending', { limit: 200 });
            return all.filter(h => !h.toWorkerId || h.toWorkerId === workerId);
        });
    }

    /** Accept a pending handoff and put the Task back into `running`. */
    accept(handoffId, { workerId } = {}) {
        if (!workerId) throw validationError('workerId is required to accept a handoff');
        return this._uow((repos) => {
            const handoff = repos.engine.handoffs.getById(handoffId);
            if (!handoff) throw notFoundError(`handoff ${handoffId} does not exist`);
            if (handoff.status !== 'pending') throw conflictError(`handoff is ${handoff.status}`);
            if (handoff.toWorkerId && handoff.toWorkerId !== workerId) {
                throw conflictError('handoff is assigned to another worker');
            }

            const accepted = repos.engine.handoffs.accept(handoffId, { toWorkerId: workerId });
            if (!accepted) throw conflictError('handoff was taken by another worker');

            const task = repos.tasks.getById(handoff.taskId);
            if (task && task.status === 'handoff') {
                const moved = repos.tasks.updateCas({
                    taskId: task.taskId,
                    ownerId: task.ownerId,
                    expected: { expectedStatus: 'handoff' },
                    patch: { status: 'running' }
                });
                if (moved.missing || moved.conflict) throw conflictError('task changed while accepting the handoff');
            }

            appendEventAndOutbox(repos, {
                taskId: handoff.taskId,
                runId: handoff.runId,
                eventType: 'handoff_accepted',
                entityType: 'handoff',
                entityId: handoffId,
                payload: { handoffId, workerId },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(handoff.taskId, 'handoff_accepted')
            });

            return accepted;
        });
    }

    complete(handoffId, { status = 'completed', reason = null, resultSummary = null } = {}) {
        return this._uow((repos) => {
            const handoff = repos.engine.handoffs.getById(handoffId);
            if (!handoff) throw notFoundError(`handoff ${handoffId} does not exist`);
            const done = repos.engine.handoffs.complete(handoffId, { status, reason });
            if (!done) throw conflictError(`handoff is ${handoff.status} and cannot be completed`);

            appendEventAndOutbox(repos, {
                taskId: handoff.taskId,
                runId: handoff.runId,
                eventType: 'handoff_completed',
                entityType: 'handoff',
                entityId: handoffId,
                payload: { handoffId, status, reason, resultSummary },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(handoff.taskId, 'handoff_completed')
            });
            return done;
        });
    }

    /** Human-readable brief for the next worker (also stored in the package). */
    renderBrief(packageData) {
        const pkg = buildHandoffPackage(packageData);
        const lines = [`# Handoff (v${pkg.packageVersion})`, `Goal: ${pkg.taskGoal}`];
        if (pkg.subtaskGoal) lines.push(`Subtask: ${pkg.subtaskGoal}`);
        const block = (title, items) => {
            if (!items.length) return;
            lines.push('', `${title}:`);
            for (const item of items) lines.push(`- ${typeof item === 'string' ? item : JSON.stringify(item)}`);
        };
        block('Completed', pkg.completedWork);
        block('Remaining', pkg.remainingWork);
        block('Decisions', pkg.decisions);
        block('Constraints', pkg.constraints);
        block('Changed files', pkg.changedFiles);
        block('Artifacts', pkg.artifacts);
        block('Tests', pkg.tests);
        block('Known issues', pkg.knownIssues);
        block('Next steps', pkg.nextSteps);
        const refs = Object.entries(pkg.refs).filter(([, v]) => v);
        if (refs.length) lines.push('', `Refs: ${refs.map(([k, v]) => `${k}=${v}`).join(', ')}`);
        return lines.join('\n');
    }
}

module.exports = {
    PACKAGE_VERSION,
    DIRECTIONS,
    buildHandoffPackage,
    buildPackageFromCheckpoint,
    renderCheckpointPrompt: summarizeCheckpointForPrompt,
    HandoffManager
};
