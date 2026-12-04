/**
 * Today AI P2 Task State Machine
 *
 * One place that decides what a Task / TaskRun / Session may become. Everything
 * (engine, recovery, HTTP) validates through this module so the DB never has to
 * guess a state, and so recovery can only move a task along a legal edge.
 *
 * Storage mapping (P1.5 decision, unchanged by P2):
 * - `tasks.status` holds the coarse Architecture v2.1 value.
 * - States that the `tasks` CHECK constraint does not carry
 *   (`waiting_approval`, `paused`) live in `metadata_json.workflowStatus`; the
 *   *effective* status is `workflowStatus || status`, which is what this module
 *   validates. `sqliteRepositories.effectiveTaskStatus()` reads it in SQL.
 * - `task_runs.status` is limited to running/completed/failed/aborted/timeout
 *   by the P1 schema; "interrupted" is modelled as `failed` +
 *   failure_reason='interrupted_by_restart'.
 * - `sessions.status` uses the P1 schema set.
 *
 * Transitions are data, so illegal moves are rejected before any write.
 */

const { validationError, conflictError } = require('../domainErrors');

const TASK_STATES = [
    'pending', 'running', 'waiting_approval', 'paused', 'blocked',
    'handoff', 'completed', 'failed', 'cancelled'
];

const TASK_TRANSITIONS = {
    // `pending → handoff` is the dispatch brief: a task can be handed to a
    // worker before it ever starts (orchestrator_to_worker).
    pending: ['running', 'handoff', 'blocked', 'cancelled'],
    running: ['waiting_approval', 'paused', 'blocked', 'handoff', 'completed', 'failed', 'cancelled'],
    waiting_approval: ['running', 'paused', 'handoff', 'failed', 'cancelled'],
    paused: ['running', 'handoff', 'failed', 'cancelled'],
    blocked: ['running', 'handoff', 'failed', 'cancelled'],
    handoff: ['running', 'failed', 'cancelled'],
    completed: [],
    failed: [],
    cancelled: []
};

const TASK_TERMINAL = ['completed', 'failed', 'cancelled'];
const TASK_ACTIVE = ['running', 'waiting_approval', 'paused', 'handoff'];
const TASK_RETRYABLE = ['pending', 'blocked', 'paused', 'handoff'];

const RUN_STATES = ['running', 'completed', 'failed', 'aborted', 'timeout'];
const RUN_TERMINAL = ['completed', 'failed', 'aborted', 'timeout'];
const RUN_TRANSITIONS = {
    running: ['completed', 'failed', 'aborted', 'timeout'],
    completed: [],
    failed: [],
    aborted: [],
    timeout: []
};

const SESSION_STATES = ['created', 'active', 'paused', 'interrupted', 'completed', 'failed', 'cancelled', 'expired'];
const SESSION_TERMINAL = ['completed', 'failed', 'cancelled', 'expired'];
const SESSION_TRANSITIONS = {
    created: ['active', 'paused', 'cancelled', 'failed', 'expired'],
    active: ['paused', 'interrupted', 'completed', 'failed', 'cancelled', 'expired'],
    paused: ['active', 'interrupted', 'completed', 'cancelled', 'expired'],
    interrupted: ['active', 'completed', 'failed', 'cancelled', 'expired'],
    completed: [],
    failed: [],
    cancelled: [],
    expired: []
};

function assertState(kind, state, states) {
    if (!states.includes(state)) {
        throw validationError(`${kind} state is invalid: ${state}`);
    }
    return state;
}

function canTransition(map, from, to) {
    return Array.isArray(map[from]) && map[from].includes(to);
}

/** Throwing validator used before any persistent write. */
function assertTaskTransition(from, to) {
    assertState('task', from, TASK_STATES);
    assertState('task', to, TASK_STATES);
    if (from === to) return to;
    if (!canTransition(TASK_TRANSITIONS, from, to)) {
        throw conflictError(`task cannot move from ${from} to ${to}`);
    }
    return to;
}

function assertRunTransition(from, to) {
    assertState('task_run', from, RUN_STATES);
    assertState('task_run', to, RUN_STATES);
    if (from === to) return to;
    if (!canTransition(RUN_TRANSITIONS, from, to)) {
        throw conflictError(`task_run cannot move from ${from} to ${to}`);
    }
    return to;
}

function assertSessionTransition(from, to) {
    assertState('session', from, SESSION_STATES);
    assertState('session', to, SESSION_STATES);
    if (from === to) return to;
    if (!canTransition(SESSION_TRANSITIONS, from, to)) {
        throw conflictError(`session cannot move from ${from} to ${to}`);
    }
    return to;
}

const nextTaskStates = (from) => (TASK_TRANSITIONS[from] || []).slice();
const taskIsTerminal = (state) => TASK_TERMINAL.includes(state);
const taskIsActive = (state) => TASK_ACTIVE.includes(state);
const taskIsRetryable = (state) => TASK_RETRYABLE.includes(state);
const runIsTerminal = (state) => RUN_TERMINAL.includes(state);
const sessionIsTerminal = (state) => SESSION_TERMINAL.includes(state);

/**
 * Map a runtime outcome onto the state machine.
 * timeout/abort are legal Task ends; an unknown error is a plain failure.
 */
function outcomeToTaskStatus(outcome) {
    if (outcome === 'completed') return 'completed';
    if (outcome === 'aborted' || outcome === 'cancelled') return 'cancelled';
    if (outcome === 'timeout') return 'failed';
    return 'failed';
}

function outcomeToRunStatus(outcome) {
    if (outcome === 'completed') return 'completed';
    if (outcome === 'aborted' || outcome === 'cancelled') return 'aborted';
    if (outcome === 'timeout') return 'timeout';
    return 'failed';
}

module.exports = {
    TASK_STATES,
    TASK_TRANSITIONS,
    TASK_TERMINAL,
    TASK_ACTIVE,
    TASK_RETRYABLE,
    RUN_STATES,
    RUN_TERMINAL,
    RUN_TRANSITIONS,
    SESSION_STATES,
    SESSION_TERMINAL,
    SESSION_TRANSITIONS,
    assertTaskTransition,
    assertRunTransition,
    assertSessionTransition,
    canTransition,
    nextTaskStates,
    taskIsTerminal,
    taskIsActive,
    taskIsRetryable,
    runIsTerminal,
    sessionIsTerminal,
    outcomeToTaskStatus,
    outcomeToRunStatus
};
