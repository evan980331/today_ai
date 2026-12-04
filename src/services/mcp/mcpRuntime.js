/**
 * In-process MCP runtime. Holds live transports only in memory; persisted
 * status lives in SQLite. Core restart therefore leaves no stale child handle
 * and lifecycle recovery marks interrupted servers as errors.
 */
const path = require('path');
const { StdioTransport } = require('./transports/stdioTransport');
const { StreamableHttpTransport } = require('./transports/streamableHttpTransport');
const { redactSecrets } = require('./secretStore');

class McpRuntime {
    constructor({ credentials, transportFactory = null } = {}) {
        this.credentials = credentials;
        this.transportFactory = transportFactory;
        this.transports = new Map();
    }

    has(serverId) { return this.transports.has(serverId); }

    _make(server, ownerId, config, options = {}) {
        if (this.transportFactory) {
            return this.transportFactory(server, ownerId, config, options);
        }
        if (config.transport === 'stdio') {
            const env = this.credentials.resolveEnv(server.serverId, ownerId, config.env || {});
            const secrets = Object.values(env);
            return new StdioTransport({
                command: config.command,
                args: config.args || [],
                cwd: options.cwd || null,
                env,
                timeoutMs: options.timeoutMs || 15000,
                secrets
            });
        }
        const headers = this.credentials.resolveHeaders(server.serverId, ownerId, config.headers || {});
        const secrets = Object.values(headers).map((v) => String(v).replace(/^(Bearer|Basic)\s+/, ''));
        return new StreamableHttpTransport({
            url: config.url,
            headers,
            timeoutMs: options.timeoutMs || 15000,
            fetchImpl: options.fetchImpl || null
        });
    }

    async start(server, ownerId, config, options = {}) {
        // A second start must not leak the previous child process.
        if (this.transports.has(server.serverId)) await this.stop(server.serverId).catch(() => {});
        const transport = this._make(server, ownerId, config, options);
        let initialized;
        try {
            initialized = await transport.initialize();
            const tools = await transport.listTools();
            this.transports.set(server.serverId, transport);
            return { transport, tools, initialized };
        } catch (error) {
            try { await transport.close(); } catch { /* best effort */ }
            throw Object.assign(error, { message: redactSecrets(error && error.message, options.secrets || []) });
        }
    }

    async callTool(serverId, name, args = {}) {
        const transport = this.transports.get(serverId);
        if (!transport) throw Object.assign(new Error('MCP server is not running'), { status: 409, code: 'MCP_NOT_RUNNING' });
        return transport.callTool(name, args);
    }

    async ping(serverId, options = {}) {
        const transport = this.transports.get(serverId);
        if (!transport) throw Object.assign(new Error('MCP server is not running'), { status: 409, code: 'MCP_NOT_RUNNING' });
        return transport.ping(options);
    }

    async stop(serverId) {
        const transport = this.transports.get(serverId);
        this.transports.delete(serverId);
        if (!transport) return { stopped: true };
        return transport.close();
    }

    async stopAll() {
        const ids = Array.from(this.transports.keys());
        await Promise.all(ids.map((id) => this.stop(id).catch(() => {})));
        return { stopped: ids.length };
    }

    workspaceCwd(workspaceRoot, relative) {
        if (!relative) return workspaceRoot || null;
        return path.resolve(workspaceRoot || process.cwd(), relative);
    }
}

module.exports = { McpRuntime };
