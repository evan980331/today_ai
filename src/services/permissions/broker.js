/**
 * P9 Permission Broker.
 *
 * A policy composition layer, not a second grant store:
 * - MCP tools delegate to P8 McpPermissionManager (explicit grant + risk + audit).
 * - Native tools use the Worker's existing toolPermissions allow-list.
 * - ACP tools use the same Worker allow-list plus a risk policy.
 *
 * Only *requests* are stored in p9.permission_requests. A grant is always made
 * through the existing system: workers.tool_permissions_json or mcp_permissions.
 */
const { p9RepositoriesFor } = require('../../db/p9Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { WorkerRegistry } = require('../worker/workerRegistry');
const { PermissionManager, McpPermissionError } = require('../mcp/permissionManager');

const RISK_ORDER = { read: 0, write: 1, high: 2 };
const DEFAULT_TTL_MS = 5 * 60 * 1000;

function brokerError(code, message, status = 403) {
    return Object.assign(new Error(message), { code, status });
}

class PermissionBroker {
    constructor({ db = null, workers = null, mcp = null, events = null } = {}) {
        this.db = db;
        this.workers = workers;
        this.mcp = mcp;
        this.events = events;
    }

    _repos() { return p9RepositoriesFor(this.db || getSqliteDb()); }
    _workers() { return this.workers || WorkerRegistry.default(); }
    _mcp() { return this.mcp || new PermissionManager({ db: this.db, workers: this._workers() }); }

    _worker(workerId, ownerId) {
        const worker = this._workers().get(workerId, ownerId);
        if (!worker) throw brokerError('PERMISSION_WORKER_NOT_FOUND', 'worker not found', 404);
        return worker;
    }

    _allowed(worker, toolName) {
        const tools = worker.toolPermissions || [];
        return tools.includes('*') || tools.includes(toolName);
    }

    _emit(taskId, workerId, type, data) {
        if (!this.events || !taskId) return;
        try {
            const stream = this.events.latestForTask(taskId, data.ownerId);
            if (stream) this.events.append({ streamId: stream.streamId, type, data });
        } catch { /* audit must not break the decision */ }
    }

    /**
     * Decide one tool operation. Never throws for a policy denial: callers get
     * {allowed:false, reason}. Typed errors are reserved for invalid input or a
     * missing Worker.
     */
    async authorize({
        ownerId, workerId, taskId = null, runId = null, serverId = null,
        toolName, riskLevel = 'read', tool = null, context = {}, waitMs = 0
    } = {}) {
        if (!ownerId) throw brokerError('PERMISSION_OWNER_REQUIRED', 'ownerId is required', 401);
        if (!workerId) throw brokerError('PERMISSION_WORKER_REQUIRED', 'workerId is required', 400);
        if (!toolName) throw brokerError('PERMISSION_TOOL_REQUIRED', 'toolName is required', 400);
        if (!RISK_ORDER.hasOwnProperty(riskLevel)) throw brokerError('PERMISSION_RISK_INVALID', 'invalid risk level', 400);

        const worker = this._worker(workerId, ownerId);
        if (worker.status !== 'enabled') return { allowed: false, reason: 'PERMISSION_WORKER_DISABLED', requestId: null };

        // MCP: P8 is the only authority. Its wildcard exclusion and high-risk
        // approval rule stay in force.
        if (serverId) {
            try {
                const decision = this._mcp().authorize({
                    ownerId, workerId, serverId,
                    tool: tool || { name: toolName, riskLevel, enabled: true },
                    context
                });
                return { allowed: true, reason: 'MCP_GRANTED', requestId: null, grant: decision.grant || null, mcp: true };
            } catch (err) {
                if (err instanceof McpPermissionError) {
                    return { allowed: false, reason: err.code, requestId: null, mcp: true };
                }
                throw err;
            }
        }

        if (!this._allowed(worker, toolName)) {
            return { allowed: false, reason: 'PERMISSION_REQUIRED', requestId: null };
        }

        const autoApproveRead = worker.driver && worker.driver.config && worker.driver.config.autoApproveRead === true;
        if (riskLevel === 'read' && (autoApproveRead || !(tool && tool.needsApproval))) {
            return { allowed: true, reason: 'READ_ALLOWED', requestId: null };
        }
        if (context.approval && context.approval.status === 'approved') {
            return { allowed: true, reason: 'APPROVED_CONTEXT', requestId: null };
        }

        const request = this._repos().permissions.create({
            ownerId, taskId, runId, workerId, serverId: null, toolName, riskLevel,
            reasonCode: riskLevel === 'read' ? 'READ_REQUIRES_APPROVAL' : 'RISK_REQUIRES_APPROVAL',
            context: {
                ...context,
                // Never persist a secret or a tool argument that might carry one.
                arguments: undefined
            },
            ttlMs: context.ttlMs || DEFAULT_TTL_MS
        });
        this._emit(taskId, workerId, 'permission.requested', {
            ownerId, requestId: request.requestId, workerId, toolName, riskLevel,
            expiresAt: request.expiresAt
        });
        if (waitMs > 0) {
            const decided = await this.waitForDecision(request.requestId, ownerId, waitMs);
            return this._decisionView(decided, request);
        }
        return { allowed: false, pending: true, reason: 'PERMISSION_PENDING', requestId: request.requestId };
    }

    _decisionView(record, fallback = null) {
        const row = record || fallback;
        if (!row) return { allowed: false, reason: 'PERMISSION_NOT_FOUND', requestId: null };
        if (row.status === 'approved') return { allowed: true, reason: 'APPROVED', requestId: row.requestId };
        return {
            allowed: false,
            reason: row.status === 'expired' ? 'PERMISSION_EXPIRED' : 'PERMISSION_DENIED',
            requestId: row.requestId,
            status: row.status
        };
    }

    get(requestId, ownerId) {
        const row = this._repos().permissions.getOwned(requestId, ownerId);
        if (!row) throw brokerError('PERMISSION_NOT_FOUND', 'permission request not found', 404);
        return row;
    }

    list(ownerId, { status = 'pending', limit = 50 } = {}) {
        this._repos().permissions.expirePending(ownerId);
        return this._repos().permissions.list(ownerId, { status, limit });
    }

    async approve(requestId, ownerId, { decidedBy = 'operator', remember = false } = {}) {
        const row = this.get(requestId, ownerId);
        const decided = this._repos().permissions.decide(requestId, ownerId, { status: 'approved', decidedBy });
        if (remember && decided) this._remember(decided, decidedBy);
        this._emit(decided && decided.taskId, decided && decided.workerId, 'permission.resolved', {
            ownerId, requestId, status: 'approved'
        });
        return decided;
    }

    async deny(requestId, ownerId, { decidedBy = 'operator', reasonCode = null } = {}) {
        const row = this.get(requestId, ownerId);
        const decided = this._repos().permissions.decide(requestId, ownerId, { status: 'denied', decidedBy, reasonCode });
        this._emit(decided && decided.taskId, decided && decided.workerId, 'permission.resolved', {
            ownerId, requestId, status: 'denied'
        });
        return decided;
    }

    /** Explicit remember delegates to the existing grant system. */
    _remember(row, decidedBy) {
        if (row.serverId) {
            this._mcp().grant({
                ownerId: row.ownerId, workerId: row.workerId, serverId: row.serverId,
                toolName: row.toolName, maxRisk: row.riskLevel, allowed: true
            });
            return;
        }
        const worker = this._workers().get(row.workerId, row.ownerId);
        const tools = Array.isArray(worker.toolPermissions) ? worker.toolPermissions.slice() : [];
        if (!tools.includes(row.toolName) && !tools.includes('*')) tools.push(row.toolName);
        this._workers().update(row.workerId, row.ownerId, { toolPermissions: tools });
    }

    async waitForDecision(requestId, ownerId, timeoutMs = 5000, { intervalMs = 50 } = {}) {
        const deadline = Date.now() + Math.max(0, timeoutMs);
        while (Date.now() <= deadline) {
            const row = this._repos().permissions.getOwned(requestId, ownerId);
            if (!row) return null;
            if (row.status !== 'pending') return row;
            await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
        // Timeout is an explicit denial, never an implicit approval.
        const timed = this._repos().permissions.decide(requestId, ownerId, { status: 'expired', decidedBy: 'timeout' });
        this._emit(timed && timed.taskId, timed && timed.workerId, 'permission.resolved', {
            ownerId, requestId, status: 'expired'
        });
        return timed;
    }

    expire(ownerId = null) {
        return this._repos().permissions.expirePending(ownerId);
    }
}

module.exports = { PermissionBroker, brokerError, RISK_ORDER, DEFAULT_TTL_MS };
