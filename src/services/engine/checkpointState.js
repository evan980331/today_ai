/**
 * Today AI P2 Checkpoint State Contract
 *
 * A checkpoint must let a *new* worker in a *new* session understand the work,
 * not just read a vague paragraph. This module defines one versioned shape for
 * execution progress and validates it, so every writer (engine, manual API,
 * handoff builder) produces something a resumer can act on.
 *
 * Explicitly NOT stored here: conversation transcripts, tool output blobs,
 * artifact bytes, secrets, AbortControllers/sockets/handles. Artifacts are
 * references (paths + hashes) and long-term knowledge stays in P3 Memory.
 */

const { validationError } = require('../domainErrors');

const CHECKPOINT_FORMAT_VERSION = 1;

const ARRAY_FIELDS = [
    'completedWork', 'remainingWork', 'decisions', 'constraints',
    'changedFiles', 'artifacts', 'tests', 'knownIssues', 'nextSteps'
];

function asStringArray(value, field, { max = 100 } = {}) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw validationError(`${field} must be an array`);
    if (value.length > max) throw validationError(`${field} exceeds ${max} entries`);
    return value.map((item) => {
        if (typeof item === 'string') return item.slice(0, 4000);
        if (item && typeof item === 'object') return JSON.parse(JSON.stringify(item));
        throw validationError(`${field} entries must be strings or plain objects`);
    });
}

/**
 * Normalize a (possibly partial) state into the canonical checkpoint shape.
 * Unknown keys are dropped on purpose: the resume contract stays stable.
 */
function normalizeCheckpointState(input = {}) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw validationError('checkpoint state must be an object');
    }
    let serializable;
    try {
        serializable = JSON.parse(JSON.stringify(input));
    } catch {
        throw validationError('checkpoint state must be JSON-serializable');
    }

    const state = {
        formatVersion: CHECKPOINT_FORMAT_VERSION,
        taskGoal: typeof serializable.taskGoal === 'string' ? serializable.taskGoal.slice(0, 8000) : null,
        subtaskGoal: typeof serializable.subtaskGoal === 'string' ? serializable.subtaskGoal.slice(0, 4000) : null
    };

    for (const field of ARRAY_FIELDS) {
        state[field] = asStringArray(serializable[field], field);
    }

    const progress = serializable.progress === null || serializable.progress === undefined
        ? {}
        : serializable.progress;
    if (typeof progress !== 'object' || Array.isArray(progress)) {
        throw validationError('checkpoint progress must be an object');
    }
    state.progress = {
        phase: typeof progress.phase === 'string' ? progress.phase.slice(0, 200) : 'unknown',
        step: Number.isFinite(progress.step) ? progress.step : null,
        total: Number.isFinite(progress.total) ? progress.total : null
    };

    state.lastError = typeof serializable.lastError === 'string' ? serializable.lastError.slice(0, 4000) : null;

    const refs = serializable.refs === null || serializable.refs === undefined ? {} : serializable.refs;
    if (typeof refs !== 'object' || Array.isArray(refs)) {
        throw validationError('checkpoint refs must be an object');
    }
    state.refs = {
        taskId: refs.taskId || null,
        runId: refs.runId || null,
        sessionId: refs.sessionId || null,
        previousCheckpointId: refs.previousCheckpointId || null,
        handoffId: refs.handoffId || null
    };

    state.createdAt = typeof serializable.createdAt === 'string'
        ? serializable.createdAt
        : new Date().toISOString();

    return state;
}

/**
 * Is this checkpoint informative enough to resume from without re-guessing?
 * Requires at least a goal and one of: remaining work, next steps, or a phase.
 */
function isResumableCheckpoint(state) {
    if (!state || typeof state !== 'object') return false;
    const hasGoal = typeof state.taskGoal === 'string' && state.taskGoal.trim().length > 0;
    const hasDirection = (Array.isArray(state.remainingWork) && state.remainingWork.length > 0)
        || (Array.isArray(state.nextSteps) && state.nextSteps.length > 0)
        || (state.progress && state.progress.phase && state.progress.phase !== 'unknown');
    return hasGoal && hasDirection;
}

/** Render a compact prompt section a new session can consume directly. */
function summarizeCheckpointForPrompt(state, { maxItems = 12 } = {}) {
    if (!state) return '';
    const lines = [];
    lines.push(`Task goal: ${state.taskGoal || '(unknown)'}`);
    if (state.subtaskGoal) lines.push(`Current subtask: ${state.subtaskGoal}`);
    const section = (title, items) => {
        if (!Array.isArray(items) || items.length === 0) return;
        lines.push(`${title}:`);
        for (const item of items.slice(0, maxItems)) {
            lines.push(`  - ${typeof item === 'string' ? item : JSON.stringify(item)}`);
        }
    };
    section('Completed', state.completedWork);
    section('Remaining', state.remainingWork);
    section('Decisions', state.decisions);
    section('Constraints', state.constraints);
    section('Changed files', state.changedFiles);
    section('Tests', state.tests);
    section('Known issues', state.knownIssues);
    section('Next steps', state.nextSteps);
    if (state.progress && state.progress.phase) {
        const step = state.progress.step !== null && state.progress.total !== null
            ? ` (${state.progress.step}/${state.progress.total})`
            : '';
        lines.push(`Phase: ${state.progress.phase}${step}`);
    }
    if (state.lastError) lines.push(`Last error: ${state.lastError}`);
    return lines.join('\n');
}

module.exports = {
    CHECKPOINT_FORMAT_VERSION,
    ARRAY_FIELDS,
    normalizeCheckpointState,
    isResumableCheckpoint,
    summarizeCheckpointForPrompt
};
