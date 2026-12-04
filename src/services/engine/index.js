/**
 * Today AI P2 Execution Engine — public surface.
 */
module.exports = {
    ...require('./taskStateMachine'),
    ...require('./checkpointState'),
    ...require('./sessionManager'),
    ...require('./handoffManager'),
    ...require('./executionQueue'),
    ...require('./runtimeAdapter'),
    ...require('./resourceCoordinator'),
    ...require('./taskExecutionEngine'),
    ...require('./recoveryCoordinator'),
    // NOTE: `SessionManager` and `HandoffManager` are classes in their modules;
    // the spread above intentionally exports them alongside the helpers.
};
