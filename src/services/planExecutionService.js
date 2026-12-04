// P4-4 execution orchestration. Steps execute one at a time through the
// existing TaskExecutionService and CodeAgentLoop adapter; no worker/queue.
const { TaskService } = require('./taskService');
const { TaskExecutionService } = require('./taskExecutionService');
const { PlanService } = require('./planService');
const { WorkspaceService } = require('./workspaceService');
const { AgentCheckpointService } = require('./agentCheckpointService');
const proposalService = require('./changeProposalService');
const { PlanAgentExecutor } = require('./planAgentExecutor');

const EXECUTION_ID_RE = /^execution_[0-9a-f]{24}$/;
const activeRuns = new Map(); // planId -> { controller, promise }

function executionError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function publicStep(step) {
    return step ? { stepId: step.stepId, order: step.order, title: step.title, status: step.status } : null;
}

function progressCounts(steps) {
    const counts = { total: steps.length, pending: 0, ready: 0, running: 0, completed: 0, failed: 0, skipped: 0 };
    for (const step of steps) {
        if (Object.prototype.hasOwnProperty.call(counts, step.status)) counts[step.status] += 1;
    }
    return counts;
}

class PlanExecutionService {
    constructor({ plans = null, tasks = null, taskExecutions = null, workspaceService = null, checkpoints = null, proposals = null, executor = null } = {}) {
        this.plans = plans || PlanService.default();
        this.tasks = tasks || TaskService.default();
        this.taskExecutions = taskExecutions || TaskExecutionService.default();
        this.workspaceService = workspaceService || WorkspaceService.default();
        this.checkpoints = checkpoints || AgentCheckpointService.default();
        this.proposals = proposals || proposalService;
        this.executor = executor || new PlanAgentExecutor();
    }

    static default() {
        return new PlanExecutionService();
    }

    async _loadOwned(planId, ownerId) {
        const plan = await this.plans.getPlan(planId, ownerId);
        const task = await this.tasks.getTask(plan.taskId, ownerId);
        if (task.planId !== plan.planId) {
            throw executionError(404, 'PLAN_NOT_FOUND', 'plan is not the Task current plan');
        }
        const workspace = await this.workspaceService.getById(task.workspaceId, ownerId);
        return { plan, task, workspace };
    }

    _checkExecution(plan, task, executionId = undefined) {
        if (!plan.executionId || !EXECUTION_ID_RE.test(plan.executionId) || task.executionId !== plan.executionId ||
            (executionId !== undefined && executionId !== plan.executionId)) {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'executionId does not match the current Plan execution');
        }
        return plan.executionId;
    }

    _selectReadyStep(plan) {
        const byId = new Map(plan.steps.map((step) => [step.stepId, step]));
        return plan.steps.find((step) => step.status === 'ready' &&
            step.dependencies.every((dependencyId) => byId.get(dependencyId)?.status === 'completed')) || null;
    }

    async executeNextStep({ planId, ownerId, executionId = undefined } = {}) {
        const { plan, task } = await this._loadOwned(planId, ownerId);
        this._checkExecution(plan, task, executionId);
        if (plan.status !== 'executing' || task.status !== 'running') {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan and Task are not in an executing state');
        }
        return this._selectReadyStep(plan);
    }

    async startPlanExecution({ planId, ownerId } = {}) {
        const { plan, task } = await this._loadOwned(planId, ownerId);
        if (plan.status !== 'ready') {
            throw executionError(409, plan.status === 'executing' ? 'PLAN_ALREADY_EXECUTING' : 'PLAN_NOT_READY', `Plan cannot start from ${plan.status}`);
        }
        if (task.status !== 'pending' || task.executionId) {
            throw executionError(409, 'TASK_ALREADY_EXECUTING', `Task cannot start from ${task.status}`);
        }
        const validation = await this.plans.validatePlan(plan.planId, ownerId);
        if (!validation.valid) {
            throw executionError(400, 'PLAN_INVALID', 'Plan validation failed');
        }
        if (!this._selectReadyStep(plan)) {
            throw executionError(409, 'PLAN_NO_READY_STEP', 'Plan has no executable Step');
        }

        const startedTask = await this.taskExecutions.startTaskExecution({
            taskId: task.taskId,
            ownerId,
            expectedPlanId: plan.planId
        });
        const startedPlan = await this.plans.store.updateExecutionState(
            plan.planId, ownerId, plan.version, 'ready', plan.executionId,
            { status: 'executing', executionId: startedTask.executionId }
        );
        if (!startedPlan) {
            await this.taskExecutions.cancelTaskExecution({ taskId: task.taskId, ownerId, executionId: startedTask.executionId }).catch(() => {});
            throw executionError(409, 'PLAN_EXECUTION_CONFLICT', 'Plan changed while execution was starting');
        }
        return this.getPlanProgress(plan.planId, ownerId);
    }

    async continuePlanExecution({ planId, ownerId, executionId = undefined, signal = null } = {}) {
        const { plan, task, workspace } = await this._loadOwned(planId, ownerId);
        const currentExecutionId = this._checkExecution(plan, task, executionId);
        if (plan.status !== 'executing' || task.status !== 'running') {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan and Task are not in an executing state');
        }
        if (activeRuns.has(plan.planId)) {
            throw executionError(409, 'PLAN_STEP_ACTIVE', 'a Step is already executing');
        }
        if (plan.steps.some((step) => step.status === 'running')) {
            throw executionError(409, 'PLAN_STEP_STALE', 'a Step is marked running without an active execution request');
        }
        const step = this._selectReadyStep(plan);
        if (!step) {
            if (plan.steps.every((item) => item.status === 'completed')) return this._completePlan(plan, task);
            throw executionError(409, 'PLAN_NO_READY_STEP', 'no Step is currently executable');
        }
        const claimedSteps = plan.steps.map((item) => item.stepId === step.stepId ? { ...item, status: 'running' } : item);
        const claimedPlan = await this.plans.store.updateExecutionState(
            plan.planId, ownerId, plan.version, 'executing', currentExecutionId, { steps: claimedSteps }
        );
        if (!claimedPlan) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed before the Step could start');
        return this._executeClaimedStep({ plan: claimedPlan, task, workspace, stepId: step.stepId, executionId: currentExecutionId, signal });
    }

    async prepareBackgroundResume({ planId, ownerId, approval = null } = {}) {
        const { plan, task, workspace } = await this._loadOwned(planId, ownerId);
        if (plan.status !== 'paused' || !['paused', 'waiting_approval'].includes(task.status)) {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan and Task are not paused');
        }
        const executionId = this._checkExecution(plan, task);
        const runningStep = plan.steps.find((step) => step.status === 'running');
        if (runningStep) {
            if (!task.checkpointId) throw executionError(409, 'PLAN_STEP_UNRECOVERABLE', 'running Step has no persisted Checkpoint reference');
            await this._verifyCheckpoint(task.checkpointId, task, workspace);
            if (task.proposalId) {
                const proposal = await this._verifyProposal(task.proposalId, task, workspace);
                if (proposal.status === 'pending') {
                    if (!approval || approval.status !== 'approved') {
                        throw executionError(409, 'PLAN_APPROVAL_REQUIRED', 'explicit approval is required to resume this Step');
                    }
                    throw executionError(409, 'PLAN_PROPOSAL_NOT_APPLIED', 'proposal must be applied through the existing approval route before resume');
                }
                if (!['applied', 'rejected'].includes(proposal.status)) {
                    throw executionError(409, 'PLAN_PROPOSAL_STATE', `proposal is ${proposal.status}`);
                }
            }
        }
        await this.taskExecutions.resumeTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId });
        const resumed = await this.plans.store.updateExecutionState(
            plan.planId, task.ownerId, plan.version, 'paused', executionId, { status: 'executing' }
        );
        if (!resumed) {
            await this.taskExecutions.pauseTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId }).catch(() => {});
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while it was being resumed');
        }
        return this.getPlanProgress(plan.planId, task.ownerId);
    }

    async recoverInterruptedStep({ planId, ownerId, executionId, signal = null } = {}) {
        const { plan, task, workspace } = await this._loadOwned(planId, ownerId);
        this._checkExecution(plan, task, executionId);
        if (plan.status !== 'executing' || task.status !== 'running') {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan and Task are not in an executing state');
        }
        const step = plan.steps.find((item) => item.status === 'running');
        if (!step || !task.checkpointId) {
            throw executionError(409, 'PLAN_STEP_UNRECOVERABLE', 'running Step has no persisted Checkpoint reference');
        }
        const checkpoint = await this._verifyCheckpoint(task.checkpointId, task, workspace);
        if (checkpoint.status === 'waiting_approval') {
            const pendingProposalId = checkpoint.state && checkpoint.state.pendingProposalId;
            if (typeof pendingProposalId !== 'string' || !pendingProposalId) {
                throw executionError(409, 'PLAN_STEP_UNRECOVERABLE', 'approval Checkpoint has no pending proposal reference');
            }
            await this._verifyProposal(pendingProposalId, task, workspace, 'pending');
            await this.taskExecutions.attachProposal({ taskId: task.taskId, ownerId: task.ownerId, executionId, proposalId: pendingProposalId });
            const paused = await this.plans.store.updateExecutionState(
                plan.planId, ownerId, plan.version, 'executing', executionId, { status: 'paused' }
            );
            if (!paused) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while recovering approval state');
            return this.getPlanProgress(plan.planId, ownerId);
        }
        if (checkpoint.status === 'completed') {
            if (checkpoint.state && checkpoint.state.finalStatus === 'completed') return this._completeStep(plan, task, step.stepId, executionId);
            return this._failStep(plan, task, step.stepId, executionId, (checkpoint.state && checkpoint.state.failureReason) || 'checkpoint execution failed');
        }
        if (checkpoint.status === 'failed') {
            return this._failStep(plan, task, step.stepId, executionId, (checkpoint.state && checkpoint.state.failureReason) || 'checkpoint execution failed');
        }
        if (checkpoint.status === 'cancelled') return this._cancelFromAbort(plan, task, step.stepId, executionId);
        return this._executeClaimedStep({
            plan, task, workspace, stepId: step.stepId, executionId,
            checkpointId: task.checkpointId, proposalId: task.proposalId, signal
        });
    }

    async _executeClaimedStep({ plan, task, workspace, stepId, executionId, checkpointId = null, proposalId = null, approval = null, signal = null }) {
        if (activeRuns.has(plan.planId)) throw executionError(409, 'PLAN_STEP_ACTIVE', 'a Step is already executing');
        const step = plan.steps.find((item) => item.stepId === stepId && item.status === 'running');
        if (!step) throw executionError(409, 'PLAN_EXECUTION_STALE', 'current Step is no longer running');
        const dependencies = step.dependencies
            .map((dependencyId) => plan.steps.find((item) => item.stepId === dependencyId))
            .filter((dependency) => dependency && dependency.status === 'completed');
        const controller = new AbortController();
        const relayAbort = () => controller.abort(signal.reason);
        if (signal) {
            if (signal.aborted) relayAbort();
            else signal.addEventListener('abort', relayAbort, { once: true });
        }
        const run = { controller, promise: null };
        activeRuns.set(plan.planId, run);
        run.promise = this._runClaimedStep({
            plan, task, workspace, step, dependencies, executionId, checkpointId, proposalId, approval,
            signal: controller.signal, checkpointService: this._checkpointBindingService(task, workspace, executionId)
        });
        try {
            return await run.promise;
        } finally {
            if (signal) signal.removeEventListener('abort', relayAbort);
            if (activeRuns.get(plan.planId) === run) activeRuns.delete(plan.planId);
        }
    }

    _checkpointBindingService(task, workspace, executionId) {
        const service = this.checkpoints;
        return new Proxy(service, {
            get: (target, property) => {
                if (property === 'create') {
                    return async (input) => {
                        const checkpoint = await target.create(input);
                        await this._verifyCheckpoint(checkpoint.checkpointId, task, workspace);
                        await this.taskExecutions.attachCheckpoint({
                            taskId: task.taskId, ownerId: task.ownerId, executionId, checkpointId: checkpoint.checkpointId
                        });
                        return checkpoint;
                    };
                }
                const value = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
    }

    async _runClaimedStep({ plan, task, workspace, step, dependencies, executionId, checkpointId, proposalId, approval, signal, checkpointService }) {
        let taskNow = task;
        try {
            const latestTask = await this.tasks.getTask(task.taskId, task.ownerId);
            if (latestTask.status !== 'running' || latestTask.executionId !== executionId || latestTask.planId !== plan.planId) {
                throw executionError(409, 'PLAN_EXECUTION_STALE', 'Task execution changed before the Agent call');
            }
            taskNow = latestTask;
            const response = await this.executor.executeStep({
                task: taskNow,
                plan,
                step,
                workspace,
                dependencies,
                executionId,
                checkpointId,
                proposalId,
                approval,
                signal,
                checkpointService
            });
            const result = response && response.result && typeof response.result === 'object' ? response.result : response;
            if (!result || typeof result.ok !== 'boolean') {
                throw executionError(500, 'PLAN_AGENT_RESULT_INVALID', 'Agent executor returned an invalid result');
            }
            if (result.checkpointId) {
                await this._verifyCheckpoint(result.checkpointId, taskNow, workspace);
                taskNow = await this.taskExecutions.attachCheckpoint({
                    taskId: task.taskId, ownerId: task.ownerId, executionId, checkpointId: result.checkpointId
                });
            }
            const approvalRequired = result.code === 'APPROVAL_REQUIRED' || result.finalStatus === 'awaiting_approval';
            if (approvalRequired) {
                if (typeof result.proposalId !== 'string' || !result.proposalId) {
                    throw executionError(500, 'PLAN_AGENT_RESULT_INVALID', 'approval result is missing proposalId');
                }
                await this._verifyProposal(result.proposalId, taskNow, workspace, 'pending');
                taskNow = await this.taskExecutions.attachProposal({
                    taskId: task.taskId, ownerId: task.ownerId, executionId, proposalId: result.proposalId
                });
                const paused = await this.plans.store.updateExecutionState(
                    plan.planId, task.ownerId, plan.version, 'executing', executionId, { status: 'paused' }
                );
                if (!paused) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while approval was being recorded');
                return this.getPlanProgress(plan.planId, task.ownerId);
            }
            if (!result.ok) {
                return this._failStep(plan, taskNow, step.stepId, executionId, result.failureReason || result.code || 'Agent execution failed');
            }
            return this._completeStep(plan, taskNow, step.stepId, executionId);
        } catch (error) {
            if (signal.reason && signal.reason.code === 'BACKGROUND_LEASE_LOST') {
                throw executionError(409, 'BACKGROUND_LEASE_LOST', 'background worker lease was lost during Agent execution');
            }
            if (signal.aborted || (error && error.code === 'ABORTED')) {
                return this._cancelFromAbort(plan, taskNow, step.stepId, executionId);
            }
            if (error && ['PLAN_EXECUTION_STALE', 'TASK_EXECUTION_CONFLICT', 'TASK_NOT_FOUND'].includes(error.code)) throw error;
            return this._failStep(plan, taskNow, step.stepId, executionId, error.message || 'Agent execution failed');
        }
    }

    async recoverInterruptedStep({ planId, ownerId, executionId, signal = null } = {}) {
        const { plan, task, workspace } = await this._loadOwned(planId, ownerId);
        this._checkExecution(plan, task, executionId);
        if (plan.status !== 'executing' || task.status !== 'running') {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan and Task are not in an executing state');
        }
        const step = plan.steps.find((item) => item.status === 'running');
        if (!step || !task.checkpointId) {
            throw executionError(409, 'PLAN_STEP_UNRECOVERABLE', 'running Step has no persisted Checkpoint reference');
        }
        const checkpoint = await this._verifyCheckpoint(task.checkpointId, task, workspace);
        if (checkpoint.status === 'waiting_approval') {
            const proposalId = checkpoint.state && checkpoint.state.pendingProposalId;
            if (typeof proposalId !== 'string' || !proposalId) {
                throw executionError(409, 'PLAN_STEP_UNRECOVERABLE', 'approval Checkpoint has no pending proposal reference');
            }
            await this._verifyProposal(proposalId, task, workspace, 'pending');
            await this.taskExecutions.attachProposal({ taskId: task.taskId, ownerId: task.ownerId, executionId, proposalId });
            const paused = await this.plans.store.updateExecutionState(
                plan.planId, ownerId, plan.version, 'executing', executionId, { status: 'paused' }
            );
            if (!paused) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while recovering approval state');
            return this.getPlanProgress(plan.planId, ownerId);
        }
        if (checkpoint.status === 'completed') {
            if (checkpoint.state && checkpoint.state.finalStatus === 'completed') return this._completeStep(plan, task, step.stepId, executionId);
            return this._failStep(plan, task, step.stepId, executionId, (checkpoint.state && checkpoint.state.failureReason) || 'checkpoint execution failed');
        }
        if (checkpoint.status === 'failed') {
            return this._failStep(plan, task, step.stepId, executionId, (checkpoint.state && checkpoint.state.failureReason) || 'checkpoint execution failed');
        }
        if (checkpoint.status === 'cancelled') return this._cancelFromAbort(plan, task, step.stepId, executionId);
        return this._executeClaimedStep({
            plan, task, workspace, stepId: step.stepId, executionId,
            checkpointId: task.checkpointId, proposalId: task.proposalId, signal
        });
    }

    async _verifyCheckpoint(checkpointId, task, workspace) {
        const checkpoint = await this.checkpoints.getById(checkpointId, task.ownerId, { sessionId: workspace.sessionId });
        if (checkpoint.workspaceId !== task.workspaceId || checkpoint.sessionId !== workspace.sessionId) {
            throw executionError(404, 'PLAN_CHECKPOINT_MISMATCH', 'checkpoint owner/session/workspace does not match Task');
        }
        return checkpoint;
    }

    async _verifyProposal(proposalId, task, workspace, expectedStatus = undefined) {
        const proposal = await this.proposals.get({ proposalId, owner: task.ownerId, sessionId: workspace.sessionId });
        if (proposal.workspaceId !== task.workspaceId || proposal.sessionId !== workspace.sessionId) {
            throw executionError(404, 'PLAN_PROPOSAL_MISMATCH', 'proposal owner/session/workspace does not match Task');
        }
        if (expectedStatus && proposal.status !== expectedStatus) {
            throw executionError(409, 'PLAN_PROPOSAL_STATE', `proposal is ${proposal.status}`);
        }
        return proposal;
    }

    async _completeStep(plan, task, stepId, executionId) {
        this._assertRunningStep(plan, task, stepId, executionId, ['executing']);
        const steps = plan.steps.map((step) => step.stepId === stepId ? { ...step, status: 'completed' } : { ...step });
        const byId = new Map(steps.map((step) => [step.stepId, step]));
        for (const step of steps) {
            if (step.status === 'pending' && step.dependencies.every((dependencyId) => byId.get(dependencyId)?.status === 'completed')) {
                step.status = 'ready';
            }
        }
        const updated = await this.plans.store.updateExecutionState(
            plan.planId, task.ownerId, plan.version, 'executing', executionId, { steps }
        );
        if (!updated) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while Step progress was being saved');
        if (updated.steps.every((step) => step.status === 'completed')) return this._completePlan(updated, task);
        return this.getPlanProgress(plan.planId, task.ownerId);
    }

    async _completePlan(plan, task) {
        if (plan.status !== 'executing' || task.status !== 'running' || plan.executionId !== task.executionId ||
            !plan.steps.length || !plan.steps.every((step) => step.status === 'completed')) {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan is not ready to complete');
        }
        await this.taskExecutions.completeTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId: plan.executionId });
        const completed = await this.plans.store.updateExecutionState(
            plan.planId, task.ownerId, plan.version, 'executing', plan.executionId, { status: 'completed' }
        );
        if (!completed) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while completion was being saved');
        return this.getPlanProgress(plan.planId, task.ownerId);
    }

    async _failStep(plan, task, stepId, executionId, reason) {
        this._assertRunningStep(plan, task, stepId, executionId, ['executing', 'paused']);
        const steps = plan.steps.map((step) => step.stepId === stepId ? { ...step, status: 'failed' } : { ...step });
        await this.taskExecutions.failTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId });
        const failed = await this.plans.store.updateExecutionState(
            plan.planId, task.ownerId, plan.version, plan.status, executionId, { status: 'failed', steps }
        );
        if (!failed) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while failure was being saved');
        return { ...(await this.getPlanProgress(plan.planId, task.ownerId)), failureReason: reason };
    }

    async _cancelFromAbort(plan, task, stepId, executionId) {
        this._assertRunningStep(plan, task, stepId, executionId, ['executing', 'paused']);
        const steps = plan.steps.map((step) => {
            if (step.stepId === stepId && step.status === 'running') return { ...step, status: 'failed' };
            if (step.status === 'pending' || step.status === 'ready') return { ...step, status: 'skipped' };
            return { ...step };
        });
        await this.taskExecutions.cancelTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId });
        const cancelled = await this.plans.store.updateExecutionState(
            plan.planId, task.ownerId, plan.version, plan.status, executionId, { status: 'cancelled', steps }
        );
        if (!cancelled) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while cancellation was being saved');
        return this.getPlanProgress(plan.planId, task.ownerId);
    }

    _assertRunningStep(plan, task, stepId, executionId, planStatuses) {
        if (!planStatuses.includes(plan.status) || task.status !== 'running' ||
            plan.executionId !== executionId || task.executionId !== executionId ||
            !plan.steps.some((step) => step.stepId === stepId && step.status === 'running')) {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Step or execution state changed before mutation');
        }
    }

    async pausePlanExecution({ planId, ownerId } = {}) {
        const { plan, task } = await this._loadOwned(planId, ownerId);
        this._checkExecution(plan, task);
        if (plan.status !== 'executing' || task.status !== 'running') {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan and Task are not executing');
        }
        if (activeRuns.has(plan.planId) || plan.steps.some((step) => step.status === 'running')) {
            throw executionError(409, 'PLAN_STEP_ACTIVE', 'pause is only available between Step executions');
        }
        await this.taskExecutions.pauseTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId: plan.executionId });
        const paused = await this.plans.store.updateExecutionState(
            plan.planId, task.ownerId, plan.version, 'executing', plan.executionId, { status: 'paused' }
        );
        if (!paused) {
            await this.taskExecutions.resumeTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId: plan.executionId }).catch(() => {});
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while it was being paused');
        }
        return this.getPlanProgress(plan.planId, task.ownerId);
    }

    async resumePlanExecution({ planId, ownerId, approval = null } = {}) {
        const { plan, task, workspace } = await this._loadOwned(planId, ownerId);
        if (plan.status !== 'paused' || !['paused', 'waiting_approval'].includes(task.status)) {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan and Task are not paused');
        }
        const executionId = this._checkExecution(plan, task);
        const runningStep = plan.steps.find((step) => step.status === 'running');
        if (!runningStep) {
            await this.taskExecutions.resumeTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId });
            const resumed = await this.plans.store.updateExecutionState(
                plan.planId, task.ownerId, plan.version, 'paused', executionId, { status: 'executing' }
            );
            if (!resumed) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while it was being resumed');
            return this.getPlanProgress(plan.planId, task.ownerId);
        }
        if (!task.checkpointId) throw executionError(409, 'PLAN_EXECUTION_STALE', 'running Step has no checkpoint to resume');
        const checkpoint = await this._verifyCheckpoint(task.checkpointId, task, workspace);
        if (task.proposalId) {
            const proposal = await this._verifyProposal(task.proposalId, task, workspace);
            if (proposal.status === 'applied') {
                await this.taskExecutions.resumeTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId });
                const resumed = await this.plans.store.updateExecutionState(
                    plan.planId, task.ownerId, plan.version, 'paused', executionId, { status: 'executing' }
                );
                if (!resumed) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while approval was being resumed');
                return this._completeStep(resumed, { ...task, status: 'running' }, runningStep.stepId, executionId);
            }
            if (proposal.status === 'rejected') {
                await this.taskExecutions.resumeTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId });
                return this._failStep(plan, { ...task, status: 'running' }, runningStep.stepId, executionId, 'proposal was rejected');
            }
            if (proposal.status !== 'pending') {
                throw executionError(409, 'PLAN_PROPOSAL_STATE', `proposal is ${proposal.status}`);
            }
            if (!approval || approval.status !== 'approved') {
                throw executionError(409, 'PLAN_APPROVAL_REQUIRED', 'explicit approval is required to resume this Step');
            }
        } else if (checkpoint.status === 'completed') {
            const finalStatus = checkpoint.state && checkpoint.state.finalStatus;
            await this.taskExecutions.resumeTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId });
            const resumed = await this.plans.store.updateExecutionState(
                plan.planId, task.ownerId, plan.version, 'paused', executionId, { status: 'executing' }
            );
            if (!resumed) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while checkpoint completion was being reconciled');
            if (finalStatus === 'completed') return this._completeStep(resumed, { ...task, status: 'running' }, runningStep.stepId, executionId);
            return this._failStep(resumed, { ...task, status: 'running' }, runningStep.stepId, executionId, checkpoint.state.failureReason || 'checkpoint execution failed');
        } else if (checkpoint.status === 'failed' || checkpoint.status === 'cancelled') {
            await this.taskExecutions.resumeTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId });
            if (checkpoint.status === 'cancelled') return this._cancelFromAbort(plan, { ...task, status: 'running' }, runningStep.stepId, executionId);
            return this._failStep(plan, { ...task, status: 'running' }, runningStep.stepId, executionId, checkpoint.state.failureReason || 'checkpoint execution failed');
        }

        await this.taskExecutions.resumeTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId });
        const resumed = await this.plans.store.updateExecutionState(
            plan.planId, task.ownerId, plan.version, 'paused', executionId, { status: 'executing' }
        );
        if (!resumed) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while it was being resumed');
        return this._executeClaimedStep({
            plan: resumed,
            task: { ...task, status: 'running' },
            workspace,
            stepId: runningStep.stepId,
            executionId,
            checkpointId: task.checkpointId,
            proposalId: task.proposalId,
            approval
        });
    }

    async cancelPlanExecution({ planId, ownerId } = {}) {
        const { plan, task } = await this._loadOwned(planId, ownerId);
        this._checkExecution(plan, task);
        if (!['executing', 'paused'].includes(plan.status)) {
            throw executionError(409, 'PLAN_EXECUTION_STALE', `Plan cannot be cancelled from ${plan.status}`);
        }
        const active = activeRuns.get(plan.planId);
        if (active) {
            active.controller.abort();
            return active.promise;
        }
        if (!['running', 'paused', 'waiting_approval'].includes(task.status)) {
            throw executionError(409, 'PLAN_EXECUTION_STALE', `Task cannot be cancelled from ${task.status}`);
        }
        const steps = plan.steps.map((step) => {
            if (step.status === 'running') return { ...step, status: 'failed' };
            if (step.status === 'pending' || step.status === 'ready') return { ...step, status: 'skipped' };
            return { ...step };
        });
        await this.taskExecutions.cancelTaskExecution({ taskId: task.taskId, ownerId: task.ownerId, executionId: plan.executionId });
        const cancelled = await this.plans.store.updateExecutionState(
            plan.planId, task.ownerId, plan.version, plan.status, plan.executionId, { status: 'cancelled', steps }
        );
        if (!cancelled) throw executionError(409, 'PLAN_EXECUTION_STALE', 'Plan changed while it was being cancelled');
        return this.getPlanProgress(plan.planId, task.ownerId);
    }

    async getPlanProgress(planId, ownerId) {
        const { plan, task } = await this._loadOwned(planId, ownerId);
        if (plan.executionId && task.executionId !== plan.executionId) {
            throw executionError(409, 'PLAN_EXECUTION_STALE', 'Task and Plan execution references differ');
        }
        const current = plan.steps.find((step) => step.status === 'running') ||
            (['ready', 'executing', 'paused'].includes(plan.status) ? this._selectReadyStep(plan) : null);
        return {
            planId: plan.planId,
            taskId: task.taskId,
            status: plan.status,
            executionId: task.executionId,
            progress: progressCounts(plan.steps),
            currentStep: publicStep(current)
        };
    }
}

module.exports = { PlanExecutionService, progressCounts };
