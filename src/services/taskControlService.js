// P5.9 owner-scoped Task control used by the IDE and Stella Chat.
//
// The Discord Gateway keeps its own operator flow; this service implements the
// same safety rules for the formal Core API without touching the Gateway:
// - owner comes from the authenticated session, never from the body;
// - terminal Tasks cannot be paused/cancelled;
// - a leased queue row is never silently cancelled;
// - resume re-dispatches through the unified entry (Worker choice stays there).
const { withUnitOfWork } = require('../db/sqliteUnitOfWork');

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const IN_FLIGHT = new Set(['running']);

function controlError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function requireOwner(ownerId) {
    if (typeof ownerId !== 'string' || !ownerId.trim()) throw controlError(401, 'OWNER_REQUIRED', '未授權：請先登入');
    return ownerId.trim();
}

function requireTaskId(taskId) {
    if (typeof taskId !== 'string' || !/^task_[0-9a-f]{24}$/.test(taskId)) {
        throw controlError(400, 'TASK_INVALID', 'taskId is required');
    }
    return taskId;
}

class TaskControlService {
    constructor({ db = null, dispatch = null, logger = console } = {}) {
        this.db = db;
        this.dispatch = dispatch;
        this.logger = logger;
    }

    _uow(fn) {
        return withUnitOfWork(fn, { db: this.db });
    }

    _task(ownerId, taskId) {
        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, ownerId));
        if (!task) throw controlError(404, 'TASK_NOT_FOUND', '找不到此 Task');
        return task;
    }

    _activeQueue(taskId) {
        return this._uow((repos) => repos.engine.queue.getActiveForTask(taskId));
    }

    _engine() {
        if (!this.dispatch || typeof this.dispatch._orchestratorInstance !== 'function') return null;
        try {
            return this.dispatch._orchestratorInstance().engine || null;
        } catch {
            return null;
        }
    }

    _setStatus(taskId, ownerId, expectedStatus, status) {
        const out = this._uow((repos) => repos.tasks.updateCas({
            taskId,
            ownerId,
            expected: { expectedStatus },
            patch: { status }
        }));
        if (out && out.missing) throw controlError(404, 'TASK_NOT_FOUND', '找不到此 Task');
        if (out && out.conflict) throw controlError(409, 'TASK_CONFLICT', 'Task 狀態已改變，請重試');
        return out.record;
    }

    async pause({ ownerId, taskId } = {}) {
        const who = requireOwner(ownerId);
        const id = requireTaskId(taskId);
        const task = this._task(who, id);
        if (TERMINAL.has(task.status)) throw controlError(409, 'TASK_TERMINAL', `Task 已 ${task.status}，不能暫停`);
        if (task.status === 'paused') return { task, paused: true, alreadyPaused: true };
        const engine = this._engine();
        if (engine && engine.inFlight && engine.inFlight.has(id)) {
            throw controlError(409, 'TASK_IN_FLIGHT', 'Task 正在執行中，請在 attempt 邊界暫停或先取消');
        }
        const active = this._activeQueue(id);
        if (active && (active.status === 'leased' || active.status === 'running')) {
            throw controlError(409, 'TASK_QUEUE_LEASED', 'Queue 已被 Worker 租用，請等 attempt 結束');
        }
        if (active) {
            try {
                this._uow((repos) => repos.engine.queue.cancel(active.queueId, { reason: 'paused_by_operator' }));
            } catch { /* already terminal */ }
        }
        const updated = this._setStatus(id, who, task.status, 'paused');
        return { task: updated, paused: true };
    }

    async resume({ ownerId, taskId } = {}) {
        const who = requireOwner(ownerId);
        const id = requireTaskId(taskId);
        const task = this._task(who, id);
        if (task.status !== 'paused') throw controlError(409, 'TASK_NOT_PAUSED', `Task 目前是 ${task.status}，不是 paused`);
        const updated = this._setStatus(id, who, 'paused', 'running');
        let dispatch = null;
        if (this.dispatch && typeof this.dispatch.dispatchTask === 'function') {
            try {
                dispatch = await this.dispatch.dispatchTask({ taskId: id, ownerId: who, wait: false });
            } catch (error) {
                if (this.logger && this.logger.warn) this.logger.warn('[TaskControl] resume dispatch failed:', error && error.message);
                dispatch = { status: 'dispatch_failed', reason: error && error.message };
            }
        }
        return { task: updated, dispatch };
    }

    async cancel({ ownerId, taskId } = {}) {
        const who = requireOwner(ownerId);
        const id = requireTaskId(taskId);
        const task = this._task(who, id);
        if (TERMINAL.has(task.status)) throw controlError(409, 'TASK_TERMINAL', `Task 已 ${task.status}，不能取消`);
        const engine = this._engine();
        let engineResult = null;
        if (engine && typeof engine.cancelTask === 'function') {
            try {
                engineResult = await engine.cancelTask({ taskId: id, ownerId: who, reason: 'cancelled_from_ide' });
            } catch (error) {
                if (this.logger && this.logger.warn) this.logger.warn('[TaskControl] engine cancel failed:', error && error.message);
            }
        }
        const active = this._activeQueue(id);
        if (active) {
            try {
                this._uow((repos) => repos.engine.queue.cancel(active.queueId, { reason: 'cancelled_by_operator' }));
            } catch { /* already terminal */ }
        }
        let latest = this._task(who, id);
        if (!TERMINAL.has(latest.status)) {
            latest = this._setStatus(id, who, latest.status, 'cancelled');
        }
        return {
            task: latest,
            cancelRequested: !!(engineResult && engineResult.cancelRequested),
            inFlight: !!(engineResult && engineResult.inFlight)
        };
    }
}

module.exports = { TaskControlService, controlError, TERMINAL, IN_FLIGHT };
