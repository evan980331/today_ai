/**
 * P10 Computer Use Platform composition root.
 *
 * One place builds the driver registry, kill switch, artifact store, permission
 * guard, session service and runtime adapter so the API, the orchestrator and
 * tests all share the same wiring.
 */
const { ComputerDriverRegistry, createDefaultComputerDriverRegistry } = require('./driverRegistry');
const { ComputerKillSwitch } = require('./killSwitch');
const { ComputerArtifactStore } = require('./artifactStore');
const { ComputerPermissionGuard } = require('./permissionGuard');
const { ComputerSessionService } = require('./sessionService');
const { createComputerUseRuntime } = require('./computerUseRuntime');
const { ComputerSessionSandbox } = require('./sessionSandbox');

function createComputerServices({
    db = null, drivers = null, artifactsBaseDir = null, logger = console, sandbox = null
} = {}) {
    const registry = drivers || createDefaultComputerDriverRegistry();
    if (!(registry instanceof ComputerDriverRegistry) && typeof registry.list !== 'function') {
        throw new Error('drivers must be a ComputerDriverRegistry');
    }
    const killSwitch = new ComputerKillSwitch({ db });
    const limits = sandbox || new ComputerSessionSandbox();
    const artifacts = new ComputerArtifactStore({ db, baseDir: artifactsBaseDir, sandbox: limits });
    const guard = new ComputerPermissionGuard({ db, killSwitch });
    const sessions = new ComputerSessionService({
        db, drivers: registry, guard, killSwitch, artifacts, logger, sandbox: limits
    });
    const runtime = createComputerUseRuntime({ db, sessionService: sessions, drivers: registry });
    return { drivers: registry, killSwitch, artifacts, guard, sessions, runtime, sandbox: limits };
}

module.exports = {
    ...require('./actionSchema'),
    ...require('./driverRegistry'),
    ...require('./killSwitch'),
    ...require('./artifactStore'),
    ...require('./permissionGuard'),
    ...require('./sessionService'),
    ...require('./planner'),
    ...require('./computerUseRuntime'),
    ...require('./sessionSandbox'),
    createComputerServices
};
