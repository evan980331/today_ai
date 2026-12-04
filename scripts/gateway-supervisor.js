#!/usr/bin/env node
// P5.4.4 Gateway supervisor entry point.
//
// Runs `scripts/gateway-run.js` and restarts it only after an unexpected exit.
// A clean exit (code 0) or a forwarded Ctrl+C / SIGTERM ends the supervisor.
// It never starts LINE, Ollama, a model runtime or a background worker.
require('dotenv').config({ quiet: true });

const path = require('path');
const { GatewaySupervisor } = require('../src/services/gateway/gatewaySupervisor');
const {
    DEFAULT_FAILURE_LOG,
    DEFAULT_LOCK_FILE,
    DEFAULT_HEALTH_FILE
} = require('../src/services/gateway/gatewayLifecycle');

const script = path.join(__dirname, 'gateway-run.js');
const failureLogPath = process.env.GATEWAY_FAILURE_LOG
    ? path.resolve(process.env.GATEWAY_FAILURE_LOG)
    : DEFAULT_FAILURE_LOG;

const supervisor = new GatewaySupervisor({
    gatewayScript: script,
    failureLogPath,
    cwd: path.resolve(__dirname, '..'),
    backoffBaseMs: Number(process.env.GATEWAY_RESTART_BASE_MS) || 2000,
    backoffMaxMs: Number(process.env.GATEWAY_RESTART_MAX_MS) || 60000,
    maxRestarts: Number(process.env.GATEWAY_MAX_RESTARTS) || 5,
    restartWindowMs: Number(process.env.GATEWAY_RESTART_WINDOW_MS) || 300000
});

console.log(`${new Date().toISOString()} SUPERVISOR_START ${JSON.stringify({
    script,
    lock: process.env.GATEWAY_LOCK_FILE || DEFAULT_LOCK_FILE,
    health: process.env.GATEWAY_HEALTH_FILE || DEFAULT_HEALTH_FILE,
    failureLog: failureLogPath
})}`);

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        console.log(`${new Date().toISOString()} SUPERVISOR_STOP ${signal}`);
        supervisor.stop(signal);
    });
}

supervisor.run()
    .then((result) => {
        console.log(`${new Date().toISOString()} SUPERVISOR_EXIT ${JSON.stringify(result)}`);
        process.exit(result.reason === 'restart_budget_exhausted' ? 1 : 0);
    })
    .catch((error) => {
        console.error(`${new Date().toISOString()} SUPERVISOR_FAILED ${JSON.stringify({ message: error && error.message })}`);
        process.exit(1);
    });
