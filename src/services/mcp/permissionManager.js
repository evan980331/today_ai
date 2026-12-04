/**
 * P8 MCP permission gate.
 *
 * MCP tools are deny-by-default and independent of P4's Worker wildcard:
 * `toolPermissions: ['*']` still means native tools only. A Worker needs an
 * explicit mcp_permissions row for the server/tool. High-risk calls also need
 * an approved execution context. Every decision is audited without arguments.
 */
const { p8RepositoriesFor } = require('../../db/p8Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { WorkerRegistry } = require('../worker/workerRegistry');

class McpPermissionError extends Error {
    constructor(code, message, status = 403) {
        super(message);
        this.name = 'McpPermissionError';
        this.code = code;
        this.status = status;
    }
}

const RISK_ORDER = { read: 0, write: 1, high: 2 };

class PermissionManager {
    constructor({ db = null, workers = null } = {}) {
        this.db = db;
        this.workers = workers;
    }

    _repos() { return p8RepositoriesFor(this.db || getSqliteDb()); }
    _workers() { return this.workers || WorkerRegistry.default(); }

    grant({ ownerId, workerId, serverId, toolName, maxRisk = 'write', allowed = true }) {
        if (!ownerId) throw new McpPermissionError('MCP_FORBIDDEN', 'owner is required', 401);
        if (!workerId) throw new McpPermissionError('MCP_PERMISSION_INVALID', 'workerId is required', 400);
        if (!serverId || !toolName) throw new McpPermissionError('MCP_PERMISSION_INVALID', 'serverId and toolName are required', 400);
        if (!['read', 'write', 'high'].includes(maxRisk)) throw new McpPermissionError('MCP_PERMISSION_INVALID', 'maxRisk is invalid', 400);
        const worker = this._workers().get(workerId, ownerId);
        if (!worker) throw new McpPermissionError('MCP_WORKER_NOT_FOUND', 'worker not found', 404);
        return this._repos().mcpPermissions.upsert({ ownerId, workerId, serverId, toolName, maxRisk, allowed });
    }

    revoke(permissionId, ownerId) {
        return this._repos().mcpPermissions.remove(permissionId, ownerId);
    }

    list(ownerId, options) { return this._repos().mcpPermissions.list(ownerId, options); }

    _grantFor(ownerId, workerId, serverId, toolName) {
        const repos = this._repos();
        return repos.mcpPermissions.find(workerId, serverId, toolName, ownerId)
            || repos.mcpPermissions.find(workerId, serverId, '*', ownerId);
    }

    /**
     * Returns a decision; throws a typed error when denied. Never includes
     * arguments, tool results or credential values in the message.
     */
    authorize({ ownerId, workerId = null, serverId, tool, context = {}, audit = true }) {
        const repos = this._repos();
        let reason = null;
        let grant = null;
        if (!ownerId) reason = 'MCP_FORBIDDEN';
        else if (!workerId) reason = 'MCP_WORKER_REQUIRED';
        else if (!tool || !tool.enabled) reason = 'MCP_TOOL_DISABLED';
        else {
            let worker = null;
            try { worker = this._workers().get(workerId, ownerId); } catch { worker = null; }
            if (!worker || worker.status !== 'enabled') reason = 'MCP_WORKER_DISABLED';
            else {
                // Explicit MCP grant is mandatory. Worker '*' is deliberately ignored here.
                grant = this._grantFor(ownerId, workerId, serverId, tool.name);
                if (!grant || !grant.allowed) reason = 'MCP_PERMISSION_REQUIRED';
                else if (RISK_ORDER[tool.riskLevel] > RISK_ORDER[grant.maxRisk]) reason = 'MCP_RISK_NOT_GRANTED';
                else if (tool.riskLevel === 'high' && !(context.approval && context.approval.status === 'approved')) reason = 'MCP_APPROVAL_REQUIRED';
            }
        }
        if (reason) {
            if (audit) repos.mcpAudit.append({
                ownerId: ownerId || 'unknown', serverId, toolName: tool ? tool.name : 'unknown',
                workerId, taskId: context.taskId || null, decision: 'denied', reasonCode: reason,
                riskLevel: tool ? tool.riskLevel : null,
                approval: context.approval ? context.approval.status : null
            });
            const status = reason === 'MCP_FORBIDDEN' ? 401 : reason === 'MCP_APPROVAL_REQUIRED' ? 403 : 403;
            throw new McpPermissionError(reason, reason === 'MCP_APPROVAL_REQUIRED'
                ? 'high-risk MCP tool requires explicit approval'
                : 'MCP tool is not authorized', status);
        }
        return {
            allowed: true,
            grant,
            audit: (outcome) => repos.mcpAudit.append({
                ownerId, serverId, toolName: tool.name, workerId,
                taskId: context.taskId || null, decision: 'allowed',
                reasonCode: 'MCP_GRANTED', riskLevel: tool.riskLevel,
                approval: context.approval ? context.approval.status : null,
                status: outcome && outcome.status || null,
                durationMs: outcome && outcome.durationMs || null,
                errorCode: outcome && outcome.errorCode || null
            })
        };
    }

    check({ ownerId, workerId, serverId, tool, context = {} }) {
        return this.authorize({ ownerId, workerId, serverId, tool, context });
    }
}

module.exports = { PermissionManager, McpPermissionError, RISK_ORDER };
