/**
 * MCP connection health. Only running in-process transports are probed.
 */
const { p8RepositoriesFor } = require('../../db/p8Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { redactSecrets } = require('./secretStore');

class HealthService {
    constructor({ db = null, runtime, credentials = null, failureThreshold = 3 } = {}) {
        this.db = db;
        this.runtime = runtime;
        this.credentials = credentials;
        this.failureThreshold = failureThreshold;
        this.failures = new Map();
    }

    _repos() { return p8RepositoriesFor(this.db || getSqliteDb()); }

    async check(server, ownerId, { timeoutMs = 5000 } = {}) {
        const started = Date.now();
        let status = 'healthy';
        let errorCode = null;
        try {
            await this.runtime.ping(server.serverId, { timeoutMs });
            this.failures.delete(server.serverId);
        } catch (error) {
            errorCode = (error && error.code) || 'MCP_HEALTH_FAILED';
            const count = (this.failures.get(server.serverId) || 0) + 1;
            this.failures.set(server.serverId, count);
            status = count >= this.failureThreshold ? 'unhealthy' : 'degraded';
        }
        const latencyMs = Date.now() - started;
        this._repos().mcpHealth.append({
            serverId: server.serverId, ownerId, status, latencyMs, errorCode
        });
        this._repos().mcpServers.update(server.serverId, ownerId, {
            lastHealth: status,
            lastHealthAt: new Date().toISOString(),
            lastError: errorCode ? redactSecrets(errorCode, []) : null
        });
        return { status, latencyMs, errorCode, checkedAt: new Date().toISOString() };
    }

    list(serverId, ownerId, options) { return this._repos().mcpHealth.list(serverId, options); }
}

module.exports = { HealthService };
