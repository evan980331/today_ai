// P4-2 binding between persisted Tasks and the existing Agent execution.
// This service owns no loop, checkpoint state, proposal content, or tools.
const crypto = require('crypto');
const { TaskService } = require('./taskService');
const { WorkspaceService } = require('./workspaceService');
const { AgentCheckpointService } = require('./agentCheckpointService');
const proposalService = require('./changeProposalService');

const EXECUTION_ID_RE = /^execution_[0-9a-f]{24}$/;

function executionError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function newExecutionId() {
    return `execution_${crypto.randomBytes(12).toString('hex')}`;
}

class TaskExecutionService {
    constructor({ tasks = null, workspaceService = null, checkpoints = null, proposals = null } = {}) {
        this.tasks = tasks || TaskService.default();
        this.workspaceService = workspaceService || WorkspaceService.default();
        this.checkpoints = checkpoints || AgentCheckpointService.default();
        this.proposals = proposals || proposalService;
    }

    static default() {
        return new TaskExecutionService();
    }

    async _task(taskId, ownerId) {
        const task = await this.tasks.getTask(taskId, ownerId);
        await this.workspaceService.getById(task.workspaceId, task.ownerId);
        return task;
    }

    _checkExecution(task, executionId) {
        if (typeof executionId !== 'string' || !EXECUTION_ID_RE.test(executionId)) {
            throw executionError(400, 'TASK_EXECUTION_INVALID', 'executionId must match execution_<24 hex>');
        }
        if (!task.executionId || task.executionId !== executionId) {
            throw executionError(409, 'TASK_EXECUTION_CONFLICT', 'executionId does not match the current task execution');
        }
    }

    async _update(task, patch, status = undefined, expectedPlanId = undefined) {
        return this.tasks.updateTaskExecution(task.taskId, task.ownerId, patch, {
            expectedStatus: task.status,
            status,
            expectedPlanId
        });
    }

    async startTaskExecution({ taskId, ownerId, expectedPlanId = undefined } = {}) {
        const task = await this._task(taskId, ownerId);
        if (expectedPlanId !== undefined && (typeof expectedPlanId !== 'string' || !/^plan_[0-9a-f]{24}$/.test(expectedPlanId))) {
            throw executionError(400, 'TASK_EXECUTION_INVALID', 'expectedPlanId must match plan_<24 hex>');
        }
        if (expectedPlanId !== undefined && task.planId !== expectedPlanId) {
            throw executionError(409, 'TASK_PLAN_CONFLICT', 'Task is no longer bound to the expected Plan');
        }
        if (task.status === 'pending') {
            return this._update(task, { executionId: newExecutionId() }, 'running', expectedPlanId);
        }
        if (task.status === 'paused') {
            if (!task.executionId) {
                throw executionError(409, 'TASK_EXECUTION_INVALID', 'paused task has no executionId');
            }
            return this._update(task, {}, 'running');
        }
        throw executionError(409, 'TASK_EXECUTION_CONFLICT', `task cannot start from ${task.status}`);
    }

    async resumeTaskExecution({ taskId, ownerId, executionId } = {}) {
        const task = await this._task(taskId, ownerId);
        this._checkExecution(task, executionId);
        if (task.status !== 'paused' && task.status !== 'waiting_approval') {
            throw executionError(409, 'TASK_EXECUTION_CONFLICT', `task cannot resume from ${task.status}`);
        }
        return this._update(task, {}, 'running');
    }

    async attachCheckpoint({ taskId, ownerId, executionId, checkpointId } = {}) {
        const task = await this._task(taskId, ownerId);
        this._checkExecution(task, executionId);
        if (!['running', 'waiting_approval', 'paused'].includes(task.status)) {
            throw executionError(409, 'TASK_EXECUTION_CONFLICT', `checkpoint cannot attach while task is ${task.status}`);
        }
        const checkpoint = await this.checkpoints.getById(checkpointId, task.ownerId);
        if (checkpoint.workspaceId !== task.workspaceId) {
            throw executionError(400, 'TASK_EXECUTION_INVALID', 'checkpoint workspace does not match task workspace');
        }
        return this._update(task, { checkpointId });
    }

    async pauseTaskExecution({ taskId, ownerId, executionId, checkpointId = undefined } = {}) {
        const task = await this._task(taskId, ownerId);
        this._checkExecution(task, executionId);
        if (task.status !== 'running') {
            throw executionError(409, 'TASK_EXECUTION_CONFLICT', `task cannot pause from ${task.status}`);
        }
        const refs = {};
        if (checkpointId !== undefined) {
            const checkpoint = await this.checkpoints.getById(checkpointId, task.ownerId);
            if (checkpoint.workspaceId !== task.workspaceId) {
                throw executionError(400, 'TASK_EXECUTION_INVALID', 'checkpoint workspace does not match task workspace');
            }
            refs.checkpointId = checkpointId;
        }
        return this._update(task, refs, 'paused');
    }

    async attachProposal({ taskId, ownerId, executionId, proposalId } = {}) {
        const task = await this._task(taskId, ownerId);
        this._checkExecution(task, executionId);
        if (task.status !== 'running' && task.status !== 'waiting_approval') {
            throw executionError(409, 'TASK_EXECUTION_CONFLICT', `proposal cannot attach while task is ${task.status}`);
        }
        const proposal = await this.proposals.get({ proposalId, owner: task.ownerId });
        if (proposal.status !== 'pending') {
            throw executionError(409, 'TASK_EXECUTION_CONFLICT', `proposal is ${proposal.status}`);
        }
        if (proposal.workspaceId !== task.workspaceId) {
            throw executionError(400, 'TASK_EXECUTION_INVALID', 'proposal workspace does not match task workspace');
        }
        return this._update(task, { proposalId }, 'waiting_approval');
    }

    async completeTaskExecution({ taskId, ownerId, executionId } = {}) {
        return this._finish({ taskId, ownerId, executionId, status: 'completed' });
    }

    async failTaskExecution({ taskId, ownerId, executionId } = {}) {
        return this._finish({ taskId, ownerId, executionId, status: 'failed' });
    }

    async cancelTaskExecution({ taskId, ownerId, executionId } = {}) {
        const task = await this._task(taskId, ownerId);
        this._checkExecution(task, executionId);
        if (!['running', 'waiting_approval', 'paused'].includes(task.status)) {
            throw executionError(409, 'TASK_EXECUTION_CONFLICT', `task cannot be cancelled from ${task.status}`);
        }
        return this._update(task, {}, 'cancelled');
    }

    async _finish({ taskId, ownerId, executionId, status }) {
        const task = await this._task(taskId, ownerId);
        this._checkExecution(task, executionId);
        if (task.status !== 'running') {
            throw executionError(409, 'TASK_EXECUTION_CONFLICT', `task cannot become ${status} from ${task.status}`);
        }
        return this._update(task, {}, status);
    }
}

module.exports = { TaskExecutionService, EXECUTION_ID_RE, newExecutionId };
