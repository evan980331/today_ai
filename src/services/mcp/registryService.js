/**
 * P8 MCP registry read model and scope validation.
 */
const { p8RepositoriesFor } = require('../../db/p8Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { WorkspaceService } = require('../workspaceService');
const { validationError, notFoundError, conflictError } = require('../domainErrors');

const SCOPES = ['owner', 'project', 'workspace'];

function scopeKeyFor({ scopeType = 'owner', projectId = null, workspaceId = null }) {
    if (!SCOPES.includes(scopeType)) throw validationError('scopeType must be owner, project or workspace');
    if (scopeType === 'workspace') {
        if (!workspaceId || typeof workspaceId !== 'string') throw validationError('workspaceId is required for workspace scope');
        return `workspace:${workspaceId}`;
    }
    if (scopeType === 'project') {
        if (!projectId || typeof projectId !== 'string') throw validationError('projectId is required for project scope');
        return `project:${projectId}`;
    }
    return 'owner';
}

function publicConfig(config) {
    const cfg = config || {};
    return {
        name: cfg.name,
        slug: cfg.slug,
        description: cfg.description,
        transport: cfg.transport,
        command: cfg.command || null,
        args: Array.isArray(cfg.args) ? cfg.args.slice() : [],
        cwd: cfg.cwd || null,
        url: cfg.url || null,
        envKeys: Object.keys(cfg.env || {}),
        headerNames: Object.keys(cfg.headers || {}),
        credentials: Array.isArray(cfg.credentials) ? cfg.credentials.map((c) => ({ ...c })) : [],
        oauth: cfg.oauth ? {
            authorizationUrl: cfg.oauth.authorizationUrl,
            tokenUrl: cfg.oauth.tokenUrl,
            clientId: cfg.oauth.clientId,
            clientSecretKey: cfg.oauth.clientSecretKey || null,
            credentialKey: cfg.oauth.credentialKey || 'oauth',
            scopes: Array.isArray(cfg.oauth.scopes) ? cfg.oauth.scopes.slice() : []
        } : null,
        capabilities: Array.isArray(cfg.capabilities) ? cfg.capabilities.slice() : [],
        riskLevel: cfg.riskLevel
    };
}

function publicServer(server, { tools = null, credentials = null } = {}) {
    if (!server) return null;
    return {
        serverId: server.serverId,
        name: server.name,
        slug: server.slug,
        description: server.description,
        transport: server.transport,
        scopeType: server.scopeType,
        scopeKey: server.scopeKey,
        projectId: server.projectId,
        workspaceId: server.workspaceId,
        sourceKind: server.sourceKind,
        sourcePath: server.sourcePath,
        sourceUrl: server.sourceUrl,
        manifestHash: server.manifestHash,
        config: publicConfig(server.config),
        version: server.version,
        status: server.status,
        riskLevel: server.riskLevel,
        toolCount: server.toolCount,
        lastHealth: server.lastHealth || null,
        lastHealthAt: server.lastHealthAt || null,
        lastError: server.lastError || null,
        createdAt: server.createdAt,
        updatedAt: server.updatedAt,
        ...(tools ? { tools } : {}),
        ...(credentials ? { credentials } : {})
    };
}

class RegistryService {
    constructor({ db = null, workspaceService = null } = {}) {
        this.db = db;
        this.workspaceService = workspaceService;
    }

    _repos() { return p8RepositoriesFor(this.db || getSqliteDb()); }
    _workspaces() { return this.workspaceService || WorkspaceService.default(); }

    async validateScope({ ownerId, scopeType = 'owner', projectId = null, workspaceId = null }) {
        if (!ownerId) throw validationError('ownerId is required');
        const scopeKey = scopeKeyFor({ scopeType, projectId, workspaceId });
        if (scopeType === 'workspace') {
            try {
                await this._workspaces().getById(workspaceId, ownerId);
            } catch {
                throw notFoundError('workspace not found');
            }
        }
        if (scopeType === 'project') {
            const row = (this.db || getSqliteDb()).prepare('SELECT project_id FROM projects WHERE project_id = ?').get(projectId);
            if (!row) throw notFoundError('project not found');
        }
        return { scopeType, projectId: projectId || null, workspaceId: workspaceId || null, scopeKey };
    }

    get(serverId, ownerId) {
        const server = this._repos().mcpServers.getOwned(serverId, ownerId);
        if (!server) throw notFoundError('MCP server not found');
        return server;
    }

    view(serverId, ownerId) {
        const repos = this._repos();
        const server = this.get(serverId, ownerId);
        return publicServer(server, {
            tools: repos.mcpTools.listForServer(serverId, ownerId),
            credentials: repos.mcpCredentials.list(serverId, ownerId).map((c) => ({
                credentialId: c.credentialId, key: c.key, kind: c.kind,
                fingerprint: c.fingerprint, scopes: c.scopes, expiresAt: c.expiresAt,
                configured: true
            }))
        });
    }

    list(ownerId, { scopeType = null, projectId = null, workspaceId = null, status = null, limit = 100 } = {}) {
        let scopeKey = null;
        if (scopeType) scopeKey = scopeKeyFor({ scopeType, projectId, workspaceId });
        return this._repos().mcpServers.list({ ownerId, scopeType, scopeKey, status, limit })
            .map((server) => publicServer(server));
    }

    status(ownerId) {
        const repos = this._repos();
        const counts = repos.mcpServers.countByStatus(ownerId);
        const servers = repos.mcpServers.list({ ownerId, limit: 100 });
        return {
            counts,
            servers: servers.length,
            running: counts.running,
            errors: counts.error,
            tools: repos.mcpTools.listForOwner(ownerId, { limit: 500 }).length,
            health: servers.filter((s) => s.lastHealth === 'healthy').length,
            lastError: servers.find((s) => s.lastError)?.lastError || null
        };
    }

    tools(ownerId, { serverId = null, limit = 200 } = {}) {
        return this._repos().mcpTools.listForOwner(ownerId, { serverId, limit });
    }

    audit(ownerId, options) { return this._repos().mcpAudit.list(ownerId, options); }
    health(serverId, ownerId, options) { return this._repos().mcpHealth.list(serverId, options); }
    permissions(ownerId, options) { return this._repos().mcpPermissions.list(ownerId, options); }

    assertNameAvailable(ownerId, scopeKey, slug, exceptId = null) {
        const existing = this._repos().mcpServers.findByName(ownerId, scopeKey, slug);
        if (existing && existing.serverId !== exceptId) {
            throw conflictError(`MCP server "${slug}" already exists in this scope`);
        }
        return true;
    }
}

module.exports = { RegistryService, publicServer, publicConfig, scopeKeyFor, SCOPES };
