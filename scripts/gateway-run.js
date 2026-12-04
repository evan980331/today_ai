#!/usr/bin/env node
// P5.4.4 formal Gateway-only entry point.
//
// Starts exactly one Discord Gateway: no Express, no LINE connector, no
// background execution worker, no Ollama and no model runtime. Adds the P5.4.4
// stability layer on top of the P5.4.3 entry:
//   - single-instance PID lock (a duplicate start exits without connecting)
//   - atomically written health snapshot for external checks
//   - append-only failure log for start/ready/runtime/shutdown failures
require('dotenv').config({ quiet: true });

const path = require('path');
const { GatewayCore } = require('../src/services/gateway/gatewayCore');
const { DiscordRestTransport } = require('../src/services/gateway/discordAdapter');
const { startGateway, getGatewayManager, stopGateway } = require('../src/services/gateway/gatewayManager');
const { EntryDispatch } = require('../src/services/entry/entryDispatchService');
const { closeSqliteDb } = require('../src/db/sqliteDb');
const {
    DEFAULT_LOCK_FILE,
    DEFAULT_HEALTH_FILE,
    DEFAULT_FAILURE_LOG,
    acquireLock,
    releaseLock,
    inspectLock,
    writeHealthFile,
    removeHealthFile,
    appendFailure
} = require('../src/services/gateway/gatewayLifecycle');

const LOCK_FILE = process.env.GATEWAY_LOCK_FILE
    ? path.resolve(process.env.GATEWAY_LOCK_FILE)
    : DEFAULT_LOCK_FILE;
const HEALTH_FILE = process.env.GATEWAY_HEALTH_FILE
    ? path.resolve(process.env.GATEWAY_HEALTH_FILE)
    : DEFAULT_HEALTH_FILE;
const FAILURE_LOG = process.env.GATEWAY_FAILURE_LOG
    ? path.resolve(process.env.GATEWAY_FAILURE_LOG)
    : DEFAULT_FAILURE_LOG;

const HEALTH_INTERVAL_MS = Math.max(Number(process.env.GATEWAY_HEALTH_INTERVAL_MS) || 5000, 1000);
const READY_TIMEOUT_MS = Math.max(Number(process.env.GATEWAY_READY_TIMEOUT_MS) || 30000, 1000);

const STARTED_AT = new Date().toISOString();
let stopping = false;
let managerRef = null;
let healthTimer = null;
let lastRecordedError = null;

function stamp() {
    return new Date().toISOString();
}

function log(message, extra = null) {
    if (extra === null || extra === undefined) {
        console.log(`${stamp()} ${message}`);
        return;
    }
    console.log(`${stamp()} ${message} ${JSON.stringify(extra)}`);
}

function publicHealth(health) {
    return {
        state: health.state,
        configured: health.configured,
        botUserId: health.botUserId || null,
        session: health.session ? 'present' : null,
        sequence: health.sequence,
        lastHeartbeatAt: health.lastHeartbeatAt || null,
        lastEventAt: health.lastEventAt || null,
        connectedAt: health.connectedAt || null,
        reconnectCount: health.reconnectCount || 0,
        reconnectAttempts: health.reconnectAttempts || 0,
        lastError: health.lastError || null,
        blockedReason: health.blockedReason || null,
        stats: health.stats || null
    };
}

function writeHealth(state, extra = {}) {
    try {
        return writeHealthFile(HEALTH_FILE, {
            service: 'project-comet-gateway',
            state,
            startedAt: STARTED_AT,
            ...extra
        });
    } catch (error) {
        log('HEALTH_WRITE_FAILED', { message: error && error.message });
        return null;
    }
}

function recordFailure(type, message, extra = {}) {
    try {
        appendFailure(FAILURE_LOG, { type, message, ...extra });
    } catch (error) {
        log('FAILURE_LOG_WRITE_FAILED', { message: error && error.message });
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForReady(manager, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const health = manager.health();
        if (health.state === 'ready') return health;
        if (health.state === 'blocked' || health.blockedReason) return health;
        await sleep(250);
    }
    return manager.health();
}

async function shutdown(signal, exitCode = 0) {
    if (stopping) return;
    stopping = true;
    log('SHUTDOWN', { signal, exitCode });
    if (healthTimer) clearInterval(healthTimer);
    healthTimer = null;
    try {
        const health = managerRef ? managerRef.health() : { state: 'unknown' };
        writeHealth('stopped', { gateway: publicHealth(health), stopSignal: signal });
    } catch { /* best effort */ }
    try {
        await stopGateway();
    } catch (error) {
        log('SHUTDOWN_GATEWAY_ERROR', { message: error && error.message });
        recordFailure('shutdown_error', error && error.message);
    }
    try {
        closeSqliteDb();
    } catch (error) {
        log('SHUTDOWN_DB_ERROR', { message: error && error.message });
        recordFailure('shutdown_db_error', error && error.message);
    }
    try {
        releaseLock(LOCK_FILE);
    } catch (error) {
        log('SHUTDOWN_LOCK_ERROR', { message: error && error.message });
    }
    removeHealthFile(HEALTH_FILE);
    process.exit(exitCode);
}

async function main() {
    if (process.env.GATEWAY_DISABLE_LOCK !== '1') {
        const lock = acquireLock(LOCK_FILE, { script: __filename });
        if (!lock.acquired) {
            const holder = lock.holder || inspectLock(LOCK_FILE);
            log('GATEWAY_ALREADY_RUNNING', { reason: lock.reason, holder });
            recordFailure('duplicate_instance', 'another gateway process holds the lock', { holder });
            process.exitCode = 0;
            return;
        }
        log('LOCK_ACQUIRED', { file: LOCK_FILE, pid: process.pid });
    }

    const token = process.env.DISCORD_BOT_TOKEN;
    if (!token) {
        log('GATEWAY_START_FAILED', { reason: 'DISCORD_BOT_TOKEN missing' });
        recordFailure('start_failed', 'DISCORD_BOT_TOKEN missing');
        writeHealth('failed', { reason: 'DISCORD_BOT_TOKEN missing' });
        releaseLock(LOCK_FILE);
        process.exitCode = 1;
        return;
    }

    log('ENTRY_CHAT_MODE', {
        chat: EntryDispatch.modeFor('chat'),
        task: EntryDispatch.modeFor('task'),
        plan: EntryDispatch.modeFor('plan')
    });

    let core;
    try {
        core = GatewayCore.default();
        const transport = new DiscordRestTransport({ token });
        const initial = await startGateway({ core, transport });
        log('START', {
            started: !!initial,
            state: initial && initial.state,
            configured: initial && initial.configured
        });
    } catch (error) {
        log('GATEWAY_START_FAILED', { message: error && error.message });
        recordFailure('start_failed', error && error.message);
        writeHealth('failed', { reason: error && error.message });
        releaseLock(LOCK_FILE);
        process.exitCode = 1;
        return;
    }

    const manager = getGatewayManager();
    managerRef = manager;
    writeHealth('starting', { gateway: publicHealth(manager.health()) });

    process.on('SIGINT', () => { shutdown('SIGINT', 0); });
    process.on('SIGTERM', () => { shutdown('SIGTERM', 0); });
    process.on('uncaughtException', (error) => {
        recordFailure('uncaught_exception', error && error.message, { stack: error && error.stack });
        shutdown('uncaughtException', 1);
    });
    process.on('unhandledRejection', (reason) => {
        const message = reason instanceof Error ? reason.message : String(reason);
        recordFailure('unhandled_rejection', message);
        shutdown('unhandledRejection', 1);
    });

    const ready = await waitForReady(manager, READY_TIMEOUT_MS);
    log('READY', publicHealth(ready));
    writeHealth(ready.state || 'unknown', { gateway: publicHealth(ready) });
    if (ready.state === 'blocked' || ready.blockedReason) {
        log('GATEWAY_BLOCKED', { blockedReason: ready.blockedReason, lastError: ready.lastError });
        recordFailure('blocked', ready.blockedReason || ready.lastError || 'gateway blocked');
        await shutdown('blocked', 1);
        return;
    }
    if (ready.state !== 'ready') {
        log('GATEWAY_NOT_READY', publicHealth(ready));
        recordFailure('not_ready', `gateway state ${ready.state}`);
        await shutdown('not-ready', 1);
        return;
    }

    try {
        const recovered = core.recoverStatusWatchers();
        log('WATCHERS_RECOVERED', { recovered: recovered.recovered });
        writeHealth('ready', {
            gateway: publicHealth(manager.health()),
            watchersRecovered: recovered.recovered
        });
    } catch (error) {
        log('WATCHERS_RECOVERY_FAILED', { message: error && error.message });
        recordFailure('watcher_recovery_failed', error && error.message);
    }

    healthTimer = setInterval(() => {
        try {
            const health = manager.health();
            log('HEALTH', publicHealth(health));
            writeHealth(health.state || 'unknown', { gateway: publicHealth(health) });
            if (health.lastError && lastRecordedError !== health.lastError) {
                // Record only transitions, not every tick with the same error.
                recordFailure('runtime_error', health.lastError);
                lastRecordedError = health.lastError;
            }
        } catch (error) {
            log('HEALTH_ERROR', { message: error && error.message });
            recordFailure('health_error', error && error.message);
        }
    }, HEALTH_INTERVAL_MS);
    if (healthTimer.unref) healthTimer.unref();
}

main().catch((error) => {
    log('GATEWAY_START_FAILED', { message: error && error.message });
    recordFailure('start_failed', error && error.message);
    try { writeHealth('failed', { reason: error && error.message }); } catch { /* best effort */ }
    try { releaseLock(LOCK_FILE); } catch { /* best effort */ }
    process.exit(1);
});
