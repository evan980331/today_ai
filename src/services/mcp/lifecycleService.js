/**
 * P8 MCP lifecycle: install/start/stop/update/disable/uninstall/rollback.
 *
 * No server is auto-started on Core boot. A candidate update is started before
 * it becomes active; on failure the previous config remains active and is
 * restarted best-effort. Every transition writes a lifecycle event.
 */
const path = require('path');
const { p8RepositoriesFor } = require('../../db/p8Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { WorkspaceService } = require('../workspaceService');
const { notFoundError, conflictError, validationError } = require('../domainErrors');
const { RegistryService } = require('./registryService');
const { CredentialManager } = require('./credentialManager');
const { McpRuntime } = require('./mcpRuntime');
const { McpToolCatalog } = require('./toolCatalog');
const { HealthService } = require('./healthService');
const { approvalHashFor } = require('./installerService');
const { redactSecrets } = require('./secretStore');

function publicError(error) {
    return redactSecrets((error && error.message) || 'MCP lifecycle failed', []).slice(0, 500);
}

class LifecycleService {
    constructor({
        db = null, registry = null, credentials = null, runtime = null,
        catalog = null, health = null, workspaceService = null, now = () => Date.now()
    } = {}) {
        this.db = db;
        this.registry = registry || new RegistryService({ db, workspaceService });
        this.credentials = credentials || new CredentialManager({ db });
        this.runtime = runtime || new McpRuntime({ credentials: this.credentials });
        this.catalog = catalog || new McpToolCatalog({ db, runtime: this.runtime });
        this.healthService = health || new HealthService({ db, runtime: this.runtime, credentials: this.credentials });
        this.workspaceService = workspaceService;
        this.now = now;
    }

    _repos() { return p8RepositoriesFor(this.db || getSqliteDb()); }
    _workspaces() { return this.workspaceService || WorkspaceService.default(); }

    _event(serverId, ownerId, action, status, detail = {}) {
        this._repos().mcpLifecycle.append({ serverId, ownerId, action, status, detail });
    }

    async _cwd(server) {
        if (!server.workspaceId) return null;
        try {
            const ws = await this._workspaces().getById(server.workspaceId, server.ownerId);
            return this.runtime.workspaceCwd(ws.rootPath, server.config.cwd || null);
        } catch {
            return null;
        }
    }

    _missing(server) {
        const descriptors = (server.config && server.config.credentials) || [];
        return this.credentials.missing(server.serverId, server.ownerId, descriptors);
    }

    async _startConfig(server, config) {
        const missing = this.credentials.missing(server.serverId, server.ownerId, config.credentials || []);
        if (missing.length) {
            throw Object.assign(new Error(`missing MCP credentials: ${missing.join(', ')}`), {
                status: 409, code: 'MCP_CREDENTIALS_REQUIRED', details: { missing }
            });
        }
        const cwd = await this._cwd({ ...server, config });
        return this.runtime.start(server, server.ownerId, config, { cwd });
    }

    async start(serverId, ownerId) {
        const server = this.registry.get(serverId, ownerId);
        if (server.status === 'disabled') throw conflictError('MCP server is disabled');
        if (this.runtime.has(serverId)) return this.registry.view(serverId, ownerId);
        const version = this._repos().mcpVersions.active(serverId);
        if (!version) throw conflictError('MCP server has no active version');
        this._repos().mcpServers.setStatus(serverId, ownerId, 'starting', { lastError: null });
        this._event(serverId, ownerId, 'start', 'starting');
        try {
            const started = await this._startConfig(server, version.config);
            const tools = this.catalog.sync(serverId, ownerId, started.tools || []);
            this.catalog.register(server, ownerId, tools);
            this._repos().mcpServers.update(serverId, ownerId, {
                status: 'running', toolCount: tools.length, lastError: null,
                lastHealth: 'healthy', lastHealthAt: new Date().toISOString()
            });
            this._event(serverId, ownerId, 'start', 'running', { toolCount: tools.length });
            return this.registry.view(serverId, ownerId);
        } catch (error) {
            this._repos().mcpServers.setStatus(serverId, ownerId, 'error', { lastError: publicError(error) });
            this._event(serverId, ownerId, 'start', 'error', { errorCode: error && error.code || 'MCP_START_FAILED' });
            throw error;
        }
    }

    async stop(serverId, ownerId) {
        const server = this.registry.get(serverId, ownerId);
        await this.runtime.stop(serverId).catch(() => {});
        this.catalog.unregister(serverId);
        this._repos().mcpServers.setStatus(serverId, ownerId, 'stopped');
        this._event(serverId, ownerId, 'stop', 'stopped');
        return this.registry.view(serverId, ownerId);
    }

    async restart(serverId, ownerId) {
        await this.stop(serverId, ownerId);
        return this.start(serverId, ownerId);
    }

    async disable(serverId, ownerId) {
        const server = this.registry.get(serverId, ownerId);
        await this.runtime.stop(serverId).catch(() => {});
        this.catalog.unregister(serverId);
        this._repos().mcpTools.setEnabled(serverId, false);
        this._repos().mcpServers.setStatus(serverId, ownerId, 'disabled');
        this._event(serverId, ownerId, 'disable', 'disabled');
        return this.registry.view(serverId, ownerId);
    }

    async enable(serverId, ownerId) {
        const server = this.registry.get(serverId, ownerId);
        if (server.status !== 'disabled') return this.registry.view(serverId, ownerId);
        this._repos().mcpTools.setEnabled(serverId, true);
        this._repos().mcpServers.setStatus(serverId, ownerId, 'stopped');
        this._event(serverId, ownerId, 'enable', 'stopped');
        return this.registry.view(serverId, ownerId);
    }

    async health(serverId, ownerId) {
        const server = this.registry.get(serverId, ownerId);
        if (server.status !== 'running' || !this.runtime.has(serverId)) {
            throw conflictError('MCP server is not running');
        }
        return this.healthService.check(server, ownerId);
    }

    async update(planId, { ownerId, approve = false, approvalHash = null }) {
        const plan = this._repos().mcpPlans.get(planId, ownerId);
        if (!plan || plan.kind !== 'update' || !plan.serverId) throw notFoundError('MCP update plan not found');
        if (plan.status !== 'pending') throw conflictError(`MCP update plan is ${plan.status}`);
        if (new Date(plan.expiresAt).getTime() <= this.now()) throw conflictError('MCP update plan expired');
        if (approve !== true || approvalHash !== approvalHashFor(plan.sourceHash, plan.manifestHash)) {
            throw Object.assign(new Error('approval hash does not match the reviewed update plan'), { status: 409, code: 'MCP_PLAN_HASH_MISMATCH' });
        }
        const server = this.registry.get(plan.serverId, ownerId);
        const oldActive = this._repos().mcpVersions.active(server.serverId);
        if (!oldActive) throw conflictError('MCP server has no active version');
        const candidate = plan.manifest.server;
        const nextVersion = (this._repos().mcpVersions.latest(server.serverId)?.version || server.version) + 1;
        this._repos().mcpServers.setStatus(server.serverId, ownerId, 'updating');
        this._event(server.serverId, ownerId, 'update', 'updating', { fromVersion: server.version, toVersion: nextVersion });
        await this.runtime.stop(server.serverId).catch(() => {});
        this.catalog.unregister(server.serverId);
        try {
            const started = await this._startConfig(server, candidate);
            const version = this._repos().mcpVersions.create({
                serverId: server.serverId, version: nextVersion, config: candidate,
                manifestHash: plan.manifestHash, status: 'candidate'
            });
            this._repos().mcpVersions.supersedeAll(server.serverId);
            this._repos().mcpVersions.setStatus(server.serverId, nextVersion, 'active');
            const tools = this.catalog.sync(server.serverId, ownerId, started.tools || []);
            this.catalog.register(server, ownerId, tools);
            this._repos().mcpServers.update(server.serverId, ownerId, {
                config: candidate, version: nextVersion, status: 'running',
                manifestHash: plan.manifestHash, riskLevel: candidate.riskLevel || 'write',
                toolCount: tools.length, lastError: null
            });
            this._repos().mcpPlans.setStatus(planId, ownerId, 'consumed');
            this._event(server.serverId, ownerId, 'update', 'running', { version: nextVersion, toolCount: tools.length });
            return this.registry.view(server.serverId, ownerId);
        } catch (error) {
            try {
                this._repos().mcpVersions.create({
                    serverId: server.serverId, version: nextVersion, config: candidate,
                    manifestHash: plan.manifestHash, status: 'failed'
                });
            } catch { /* candidate may already exist */ }
            // Old config is still active in DB. Try to restore service.
            let restored = false;
            try {
                const oldStarted = await this._startConfig(server, oldActive.config);
                const oldTools = this.catalog.list(server.serverId, ownerId);
                this.catalog.register(server, ownerId, oldTools);
                void oldStarted;
                restored = true;
            } catch { /* status below records error */ }
            this._repos().mcpServers.update(server.serverId, ownerId, {
                status: restored ? 'running' : 'error',
                lastError: publicError(error)
            });
            this._event(server.serverId, ownerId, 'update', restored ? 'rolled_back' : 'error', { errorCode: error && error.code });
            throw Object.assign(new Error(restored ? 'MCP update failed; previous version restored' : 'MCP update failed and previous version could not restart'), {
                status: 502, code: restored ? 'MCP_UPDATE_ROLLED_BACK' : 'MCP_UPDATE_FAILED', cause: error
            });
        }
    }

    async rollback(serverId, ownerId, { version = null, approve = false } = {}) {
        if (approve !== true) throw validationError('explicit rollback approval is required');
        const server = this.registry.get(serverId, ownerId);
        const target = version
            ? this._repos().mcpVersions.get(serverId, Number(version))
            : this._repos().mcpVersions.list(serverId).find((v) => v.status === 'superseded');
        if (!target) throw notFoundError('MCP version not found');
        if (target.version === server.version) throw conflictError('MCP server is already on this version');
        await this.runtime.stop(serverId).catch(() => {});
        this.catalog.unregister(serverId);
        this._repos().mcpServers.setStatus(serverId, ownerId, 'updating');
        try {
            const started = await this._startConfig(server, target.config);
            this._repos().mcpVersions.supersedeAll(serverId);
            this._repos().mcpVersions.setStatus(serverId, target.version, 'active');
            const tools = this.catalog.sync(serverId, ownerId, started.tools || []);
            this.catalog.register(server, ownerId, tools);
            this._repos().mcpServers.update(serverId, ownerId, {
                config: target.config, version: target.version, status: 'running',
                manifestHash: target.manifestHash, riskLevel: target.config.riskLevel || 'write',
                toolCount: tools.length, lastError: null
            });
            this._event(serverId, ownerId, 'rollback', 'running', { version: target.version });
            return this.registry.view(serverId, ownerId);
        } catch (error) {
            this._repos().mcpServers.setStatus(serverId, ownerId, 'error', { lastError: publicError(error) });
            this._event(serverId, ownerId, 'rollback', 'error', { version: target.version });
            throw Object.assign(new Error('MCP rollback failed'), { status: 502, code: 'MCP_ROLLBACK_FAILED' });
        }
    }

    async uninstall(serverId, ownerId, { confirm = null } = {}) {
        if (confirm !== 'UNINSTALL') throw validationError('uninstall requires confirmation "UNINSTALL"');
        const server = this.registry.get(serverId, ownerId);
        this._repos().mcpServers.setStatus(serverId, ownerId, 'uninstalling');
        this._event(serverId, ownerId, 'uninstall', 'uninstalling');
        await this.runtime.stop(serverId).catch(() => {});
        this.catalog.unregister(serverId);
        this.credentials.removeForServer(serverId, ownerId);
        // Server delete cascades versions, tools and permissions; audit rows intentionally remain.
        this._repos().mcpServers.remove(serverId, ownerId);
        this._event(serverId, ownerId, 'uninstall', 'uninstalled', { name: server.name });
        return { serverId, uninstalled: true };
    }

    async checkAllRunning() {
        const rows = this._repos().mcpServers.listRunning();
        const results = [];
        for (const server of rows) {
            if (!this.runtime.has(server.serverId)) continue;
            try { results.push({ serverId: server.serverId, ...(await this.healthService.check(server, server.ownerId)) }); }
            catch (error) { results.push({ serverId: server.serverId, status: 'unhealthy', errorCode: error && error.code }); }
        }
        return results;
    }

    recoverInterrupted(ownerId = null) {
        const rows = this._repos().mcpServers.recoverInterrupted();
        for (const row of rows) {
            if (ownerId && row.owner_id !== ownerId) continue;
            this._repos().mcpTools.setEnabled(row.server_id, false);
            this._event(row.server_id, row.owner_id, 'recover', 'error', { reason: 'interrupted' });
        }
        return rows.map((row) => ({ serverId: row.server_id, ownerId: row.owner_id }));
    }

    async shutdown() {
        // Remove every dynamic wrapper before the process-global registry is
        // reused (tests, in-process restarts); child processes stop afterwards.
        for (const row of this._repos().mcpServers.listRunning()) this.catalog.unregister(row.serverId);
        await this.runtime.stopAll();
    }
}

module.exports = { LifecycleService, publicError };
