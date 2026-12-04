const app = require('./app');
const { BackgroundExecutionService } = require('./services/backgroundExecutionService');
const { LineConnector } = require('./services/lineConnector');
const { GatewayCore } = require('./services/gateway/gatewayCore');
const { DiscordRestTransport } = require('./services/gateway/discordAdapter');
const { startGateway, stopGateway } = require('./services/gateway/gatewayManager');

const PORT = parseInt(process.env.PORT, 10) || 3001;
const HOST = process.env.HOST || '127.0.0.1';

const lineConnector = new LineConnector();

const server = app.listen(PORT, HOST, () => {
    console.log(`==========================================`);
    console.log(` Today AI listening on http://${HOST}:${PORT}`);
    console.log(` ENV: ${process.env.NODE_ENV || 'development'}`);
    console.log(` OPENCODE_SERVER_URL: ${process.env.OPENCODE_SERVER_URL || '(direct run)'}`);
    console.log(` LINE Connector: ${lineConnector.isRunning() ? 'starting' : 'disabled (set LINE_CONNECTOR_ENABLED=true)'}`);
    console.log(`==========================================`);
});

// P4-5-1: after a restart, find persisted executions whose worker lease
// expired, re-validate ownership/executionId with CAS, and re-enqueue the
// single background worker. Never trusts 'executing' at face value.
BackgroundExecutionService.default().recoverInterruptedExecutions()
    .then((result) => {
        if (result && (result.enqueued > 0 || result.waitingForLease > 0 || result.stale > 0)) {
            console.log(`[BackgroundExecution] recovery ${JSON.stringify(result)}`);
        }
    })
    .catch((error) => console.error('[BackgroundExecution] recovery failed:', error.message));

// P1.5 + P2: SQLite startup recovery for interrupted tasks, queue leases,
// sessions, handoffs and resource leases. RecoveryCoordinator calls the P1.5
// scan itself, so this single idempotent pass reloads the durable queue.
try {
    const { RecoveryCoordinator } = require('./services/engine/recoveryCoordinator');
    const sqliteRec = RecoveryCoordinator.default().recover();
    if (sqliteRec.blockedTasks > 0 || sqliteRec.requeued > 0 || sqliteRec.interruptedSessions > 0) {
        console.log(`[SQLite Recovery] runs=${sqliteRec.interruptedRuns} blocked=${sqliteRec.blockedTasks} requeued=${sqliteRec.requeued} sessions=${sqliteRec.interruptedSessions}`);
    }
} catch (e) {
    console.error('[SQLite Recovery] failed:', e.message);
}


// P8: reconcile interrupted MCP lifecycle rows. Never auto-starts an external
// server; health probes only cover servers already running in this process.
try {
    const { defaultMcpPlatform } = require('./services/mcp/platform');
    const mcp = defaultMcpPlatform();
    const recovered = mcp.recoverInterrupted();
    if (recovered.length) console.log(`[P8 MCP] recovered ${recovered.length} interrupted lifecycle row(s)`);
    if (process.env.P8_MCP_HEALTH_ENABLED === 'true') {
        const every = Math.max(Number(process.env.P8_MCP_HEALTH_INTERVAL_MS) || 60000, 10000);
        const timer = setInterval(() => {
            mcp.lifecycle.checkAllRunning().catch((error) => console.error('[P8 MCP] health check failed:', error.message));
        }, every);
        if (timer.unref) timer.unref();
        console.log(`[P8 MCP] health interval ${every}ms`);
    }
} catch (error) {
    console.error('[P8 MCP] startup recovery failed:', error.message);
}

// P7: opt-in background sync (P7_SYNC_ENABLED=true) and automatic daily
// backups. Both are best-effort timers: a failure is recorded in SQLite and
// never blocks Task/Chat/Worker or crashes the server.
try {
    const { defaultSyncService } = require('./services/sync/syncService');
    const { defaultBackupManager } = require('./services/p7/backupManager');
    const sync = defaultSyncService();
    if (sync.start()) console.log('[P7 Sync] background sync started');
    else console.log('[P7 Sync] disabled (set P7_SYNC_ENABLED=true and DATABASE_URL)');

    if (process.env.P7_BACKUP_ENABLED !== 'false') {
        const backups = defaultBackupManager();
        const every = Math.max(Number(process.env.P7_BACKUP_INTERVAL_MS) || 24 * 60 * 60 * 1000, 60000);
        const timer = setInterval(() => {
            backups.createAutomatic().then((result) => {
                if (result.ok) console.log(`[P7 Backup] automatic ${result.backup.name}`);
            }).catch((error) => console.error('[P7 Backup] automatic failed:', error.message));
        }, every);
        if (timer.unref) timer.unref();
        console.log(`[P7 Backup] automatic interval ${every}ms`);
    }
} catch (error) {
    console.error('[P7] startup scheduler failed:', error.message);
}

// Start the LINE Connector after the server is accepting connections.
lineConnector.start().catch((error) => console.error('[LINE Connector] start failed:', error.message));

// P5.2 Discord Gateway is opt-in by token. A missing token leaves it disabled;
// a connection failure never stops Express, LINE, or local Workers.
if (process.env.DISCORD_BOT_TOKEN) {
    const transport = new DiscordRestTransport({ token: process.env.DISCORD_BOT_TOKEN });
    const gatewayCore = GatewayCore.default();
    startGateway({ core: gatewayCore, transport })
        .then((out) => {
            const recovered = gatewayCore.recoverStatusWatchers();
            console.log(`[Discord Gateway] ${out && out.state ? out.state : 'starting'} status-watchers=${recovered.recovered}`);
        })
        .catch((error) => console.error('[Discord Gateway] start failed:', error.message));
} else {
    console.log('[Discord Gateway] disabled (DISCORD_BOT_TOKEN not configured)');
}

function shutdown(signal) {
    console.log(`[Server] ${signal} received, shutting down`);
    lineConnector.stop().catch(() => {});
    stopGateway().catch(() => {});
    let mcpShutdown = Promise.resolve();
    try {
        mcpShutdown = require('./services/mcp/platform').defaultMcpPlatform().shutdown().catch(() => {});
    } catch { /* MCP was never initialized */ }
    // Stop claiming new Steps; the in-flight Step finishes and releases its
    // lease so the next start can recover the execution.
    BackgroundExecutionService.default().stop().catch(() => {});
    // Wait for MCP child-process cleanup before exiting; otherwise stdio
    // servers could be orphaned when the HTTP server closes first.
    mcpShutdown.finally(() => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(1), 5000).unref?.();
    });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = server;
