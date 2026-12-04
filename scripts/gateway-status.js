#!/usr/bin/env node
// P5.4.4 read-only gateway status.
//
// Reads the lock file, the health snapshot and the failure log. It never starts,
// stops or signals a process, and it prints no token or secret.
const path = require('path');
const {
    inspectLock,
    readHealthFile,
    readFailures,
    isPidAlive,
    DEFAULT_LOCK_FILE,
    DEFAULT_HEALTH_FILE,
    DEFAULT_FAILURE_LOG
} = require('../src/services/gateway/gatewayLifecycle');

const lockFile = process.env.GATEWAY_LOCK_FILE ? path.resolve(process.env.GATEWAY_LOCK_FILE) : DEFAULT_LOCK_FILE;
const healthFile = process.env.GATEWAY_HEALTH_FILE ? path.resolve(process.env.GATEWAY_HEALTH_FILE) : DEFAULT_HEALTH_FILE;
const failureLog = process.env.GATEWAY_FAILURE_LOG ? path.resolve(process.env.GATEWAY_FAILURE_LOG) : DEFAULT_FAILURE_LOG;

const lock = inspectLock(lockFile);
const health = readHealthFile(healthFile, {
    maxAgeMs: Number(process.env.GATEWAY_HEALTH_MAX_AGE_MS) || 45000
});
const failures = readFailures(failureLog, { limit: 10 });

const report = {
    ok: !!(lock.valid && lock.alive && health.present && !health.stale),
    lock: {
        file: lockFile,
        present: lock.exists,
        pid: lock.pid || null,
        alive: !!lock.alive,
        stale: !!lock.stale,
        startedAt: lock.startedAt || null,
        script: lock.script || null,
        pidAlive: lock.pid ? isPidAlive(lock.pid) : false
    },
    health: {
        file: healthFile,
        present: health.present,
        stale: health.stale,
        ageMs: health.ageMs,
        state: health.health ? health.health.state : null,
        pid: health.health ? health.health.pid : null,
        connectedAt: health.health && health.health.gateway ? health.health.gateway.connectedAt : null,
        lastHeartbeatAt: health.health && health.health.gateway ? health.health.gateway.lastHeartbeatAt : null,
        lastEventAt: health.health && health.health.gateway ? health.health.gateway.lastEventAt : null,
        reconnectCount: health.health && health.health.gateway ? health.health.gateway.reconnectCount : null,
        blockedReason: health.health && health.health.gateway ? health.health.gateway.blockedReason : null
    },
    recentFailures: failures
};

if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
} else {
    const lines = [];
    lines.push(`Gateway: ${report.ok ? 'healthy' : 'not healthy'}`);
    lines.push(`Lock: ${report.lock.present ? `pid ${report.lock.pid}${report.lock.alive ? '' : ' (stale)'}` : 'none'}`);
    lines.push(`Health: ${report.health.present ? `${report.health.state} (${report.health.ageMs}ms ago${report.health.stale ? ', STALE' : ''})` : 'missing'}`);
    if (report.health.blockedReason) lines.push(`Blocked: ${report.health.blockedReason}`);
    if (failures.length) {
        lines.push('Recent failures:');
        for (const failure of failures) lines.push(`  ${failure.at} ${failure.type}: ${failure.message}`);
    }
    console.log(lines.join('\n'));
}

process.exitCode = report.ok ? 0 : 1;
