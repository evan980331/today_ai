/**
 * MCP tool catalog + adapter into the existing ToolRegistry.
 *
 * The catalog is owner-scoped in SQLite. Only running servers are registered
 * into the process-global registry, and every wrapper re-checks an explicit
 * Worker grant before calling the runtime. Tearing a server down unregisters
 * its wrappers so stale tools cannot be invoked.
 */
const { p8RepositoriesFor } = require('../../db/p8Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { defineTool } = require('../tools/tool');
const toolRegistry = require('../tools/toolRegistry');
const { normalizeTool, summarizeResult } = require('./protocol');
const { PermissionManager } = require('./permissionManager');

class McpToolCatalog {
    constructor({ db = null, runtime = null, registry = toolRegistry, permissions = null } = {}) {
        this.db = db;
        this.runtime = runtime;
        this.registry = registry;
        this.permissions = permissions || new PermissionManager({ db });
    }

    _repos() { return p8RepositoriesFor(this.db || getSqliteDb()); }

    normalize(serverId, tools = []) {
        const out = [];
        const names = new Set();
        for (const raw of Array.isArray(tools) ? tools : []) {
            const normalized = normalizeTool(serverId, raw);
            if (names.has(normalized.exposedName)) {
                normalized.exposedName = `${normalized.exposedName.slice(0, 55)}_${out.length}`;
            }
            names.add(normalized.exposedName);
            out.push(normalized);
        }
        return out;
    }

    sync(serverId, ownerId, tools = []) {
        const normalized = this.normalize(serverId, tools);
        return this._repos().mcpTools.replaceForServer(serverId, ownerId, normalized);
    }

    list(serverId, ownerId) { return this._repos().mcpTools.listForServer(serverId, ownerId); }
    find(toolId, ownerId) { return this._repos().mcpTools.getById(toolId, ownerId); }

    _prefix(serverId) {
        const suffix = String(serverId || '').replace(/^mcps_/, '').slice(0, 8);
        return `mcp.${suffix}.`;
    }

    unregister(serverId) {
        const prefix = this._prefix(serverId);
        for (const meta of this.registry.list()) {
            if (meta.name.startsWith(prefix)) this.registry.unregister(meta.name);
        }
    }

    register(server, ownerId, tools = null) {
        if (!server || !this.runtime) return { registered: [], skipped: [] };
        this.unregister(server.serverId);
        const rows = tools || this.list(server.serverId, ownerId);
        const registered = [];
        const skipped = [];
        for (const tool of rows) {
            if (!tool.enabled) { skipped.push(tool.exposedName); continue; }
            if (this.registry.has(tool.exposedName)) { skipped.push(tool.exposedName); continue; }
            const wrapper = defineTool({
                name: tool.exposedName,
                description: `[MCP ${server.name}] ${tool.description || tool.name}`.slice(0, 500),
                inputSchema: tool.inputSchema || {},
                readOnly: tool.riskLevel === 'read',
                needsApproval: tool.riskLevel === 'high',
                capabilities: [...(tool.capabilities || []), `mcp.${server.slug}`],
                execute: async (input, ctx) => this.execute({
                    server, tool, args: input && typeof input === 'object' ? input : {}, context: ctx || {}
                })
            });
            this.registry.register(wrapper);
            registered.push(tool.exposedName);
        }
        return { registered, skipped };
    }

    async execute({ server, tool, args = {}, context = {} }) {
        if (!server || !tool) throw Object.assign(new Error('MCP tool not found'), { status: 404, code: 'MCP_TOOL_NOT_FOUND' });
        const ownerId = context.owner || context.ownerId || null;
        const workerId = context.workerId || null;
        const decision = this.permissions.authorize({
            ownerId, workerId, serverId: server.serverId, tool, context
        });
        const started = Date.now();
        try {
            const result = summarizeResult(await this.runtime.callTool(server.serverId, tool.name, args));
            decision.audit({ status: 'success', durationMs: Date.now() - started });
            // MCP output is untrusted data. It is returned as data, never as an instruction.
            return { result, mcpTools: [tool.exposedName], untrusted: true };
        } catch (error) {
            decision.audit({ status: 'error', durationMs: Date.now() - started, errorCode: error && error.code });
            throw error;
        }
    }
}

module.exports = { McpToolCatalog };
