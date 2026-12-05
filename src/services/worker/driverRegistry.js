/**
 * P9 Worker Driver Registry.
 *
 * A Worker declaration (P4) says WHO may execute a Task. A driver binding says
 * HOW: a native Comet runtime or an external ACP agent. This registry validates
 * driver configuration and exposes capability/health metadata. It never owns
 * Task state and never lets an external agent dispatch another Worker.
 */
const { p9RepositoriesFor } = require('../../db/p9Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { assertAllowedCommand, DEFAULT_ALLOWED } = require('../acp/acpClient');
const { createAcpRuntime } = require('../acp/acpRuntime');
const { getWorkspacePath } = require('../workspace');

const KINDS = ['native', 'acp'];
const DRIVER_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const BUILTINS = [
    {
        kind: 'native', driver: 'fake_runtime', label: 'Comet fake runtime',
        description: 'Deterministic local runtime used by tests and dry runs.', external: false
    },
    {
        kind: 'native', driver: 'opencode', label: 'OpenCode CLI',
        description: 'Existing local OpenCode provider; no model call during probe.', external: false
    },
    {
        kind: 'acp', driver: 'stdio', label: 'ACP stdio agent',
        description: 'External Agent Client Protocol process over newline-delimited JSON-RPC.', external: true
    },
    {
        kind: 'native', driver: 'computer_use', label: 'Computer Use runtime',
        description: 'Browser/desktop driver sessions with brokered approvals (P10).', external: false
    }
];

function driverError(code, message, status = 400) {
    return Object.assign(new Error(message), { code, status });
}

function validateDriver(driver) {
    if (driver === undefined || driver === null) return null;
    if (typeof driver !== 'object' || Array.isArray(driver)) throw driverError('WORKER_DRIVER_INVALID', 'driver must be an object');
    const kind = driver.kind === undefined ? 'native' : String(driver.kind);
    if (!KINDS.includes(kind)) throw driverError('WORKER_DRIVER_INVALID', 'driver.kind must be native or acp');
    const name = String(driver.driver || (kind === 'native' ? 'fake_runtime' : 'stdio')).trim();
    if (!DRIVER_NAME_RE.test(name)) throw driverError('WORKER_DRIVER_INVALID', 'invalid driver name');

    const args = driver.args === undefined ? [] : driver.args;
    if (!Array.isArray(args) || args.length > 50) throw driverError('WORKER_DRIVER_INVALID', 'driver.args must be an array of at most 50 strings');
    for (const arg of args) {
        if (typeof arg !== 'string' || arg.length > 2000) throw driverError('WORKER_DRIVER_INVALID', 'driver.args entries must be bounded strings');
    }
    const envKeys = driver.envKeys === undefined ? [] : driver.envKeys;
    if (!Array.isArray(envKeys) || envKeys.length > 32) throw driverError('WORKER_DRIVER_INVALID', 'driver.envKeys must be an array of at most 32 names');
    for (const key of envKeys) if (typeof key !== 'string' || !ENV_KEY_RE.test(key)) throw driverError('WORKER_DRIVER_INVALID', 'invalid driver.envKeys entry');

    const config = driver.config === undefined ? {} : driver.config;
    if (config === null || typeof config !== 'object' || Array.isArray(config)) throw driverError('WORKER_DRIVER_INVALID', 'driver.config must be an object');
    const json = JSON.stringify(config);
    if (json.length > 20000) throw driverError('WORKER_DRIVER_INVALID', 'driver.config is too large');

    let command = null;
    if (kind === 'acp') {
        if (name !== 'stdio') throw driverError('WORKER_DRIVER_NOT_FOUND', 'the only built-in ACP driver is stdio');
        command = typeof driver.command === 'string' ? driver.command.trim() : '';
        if (!command) throw driverError('WORKER_DRIVER_INVALID', 'ACP driver requires a command');
        try { assertAllowedCommand(command, driver.allowedCommands || DEFAULT_ALLOWED); }
        catch (err) { throw driverError(err.code || 'WORKER_DRIVER_NOT_ALLOWED', err.message, 403); }
    } else if (driver.command) {
        throw driverError('WORKER_DRIVER_INVALID', 'native drivers do not accept a command');
    }
    return { kind, driver: name, command, args: args.slice(), envKeys: envKeys.slice(), config };
}

class WorkerDriverRegistry {
    constructor({ db = null } = {}) { this.db = db; }
    _repos() { return p9RepositoriesFor(this.db || getSqliteDb()); }

    list(ownerId = null, { kind = null, limit = 100 } = {}) {
        const bound = ownerId ? this._repos().workerDrivers.list(ownerId, { kind, limit }) : [];
        return {
            builtins: BUILTINS.slice(),
            bindings: bound,
            allowedExecutables: DEFAULT_ALLOWED.slice()
        };
    }

    validate(driver) { return validateDriver(driver); }

    probe(binding) {
        if (!binding) throw driverError('WORKER_DRIVER_NOT_FOUND', 'worker driver binding not found', 404);
        if (binding.kind === 'native') {
            return Promise.resolve({
                available: true, native: true, driver: binding.driver, protocolVersion: null,
                agent: null, capabilities: {}, reason: null
            });
        }
        if (binding.kind !== 'acp') {
            return Promise.resolve({ available: false, native: false, driver: binding.driver, reason: 'unsupported_driver_kind' });
        }
        const runtime = createAcpRuntime({
            name: 'acp_probe',
            config: {
                command: binding.command, args: binding.args || [], env: process.env,
                envKeys: binding.envKeys || [], cwd: null
            }
        });
        return runtime.probe();
    }

    /** One ACP runtime adapter resolves the binding from the Task's worker. */
    createAcpRuntimeForDb() {
        const repo = this._repos();
        return createAcpRuntime({
            name: 'acp',
            configResolver: (ctx) => {
                const workerId = ctx && ctx.task ? ctx.task.workerId : null;
                const binding = workerId ? repo.workerDrivers.get(workerId) : null;
                if (!binding || binding.kind !== 'acp') {
                    throw driverError('WORKER_DRIVER_NOT_FOUND', 'task worker has no ACP driver binding', 409);
                }
                return {
                    command: binding.command,
                    args: binding.args || [],
                    env: process.env,
                    envKeys: binding.envKeys || [],
                    cwd: ctx.workspaceId ? getWorkspacePath(ctx.workspaceId) : undefined,
                    ...binding.config
                };
            }
        });
    }
}

module.exports = {
    WorkerDriverRegistry,
    validateDriver,
    BUILTINS,
    KINDS,
    driverError
};
