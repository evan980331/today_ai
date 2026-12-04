/**
 * Minimal MCP protocol helpers. No SDK dependency.
 */
const crypto = require('crypto');

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'project-comet', version: 'p8' };
const MAX_TOOL_RESULT_BYTES = 1024 * 1024;

function rpcError(code, message, data) {
    const err = new Error(message);
    err.code = code;
    if (data !== undefined) err.data = data;
    return err;
}

function safeRpcMessage(error) {
    if (!error || typeof error !== 'object') return 'MCP request failed';
    const message = typeof error.message === 'string' ? error.message : 'MCP request failed';
    return message.replace(/[\r\n]+/g, ' ').slice(0, 300);
}

function stable(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}

function schemaHash(schema) {
    return crypto.createHash('sha256').update(stable(schema || {})).digest('hex').slice(0, 24);
}

function sanitizeToolName(name) {
    return String(name || '')
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48) || 'tool';
}

function exposedName(serverId, toolName) {
    const suffix = String(serverId || '').replace(/^mcps_/, '').slice(0, 8) || 'server';
    return `mcp.${suffix}.${sanitizeToolName(toolName)}`.slice(0, 64);
}

function classifyRisk(tool) {
    const annotations = tool && tool.annotations && typeof tool.annotations === 'object' ? tool.annotations : {};
    const name = String(tool && tool.name || '').toLowerCase();
    const destructive = annotations.destructiveHint === true
        || /(^|[._-])(delete|remove|drop|destroy|truncate|purge|kill|write|update|create|send|post|put|patch|execute|exec|run|shell|command|upload|publish|revoke|reset)([._-]|$)/.test(name);
    const openWorld = annotations.openWorldHint === true;
    const readOnly = annotations.readOnlyHint === true;
    let risk = 'write';
    if (readOnly && !destructive && !openWorld) risk = 'read';
    if (destructive || openWorld || /(^|[._-])(delete|drop|destroy|shell|exec|command)([._-]|$)/.test(name)) risk = 'high';
    return { risk, readOnly, destructive, openWorld };
}

function normalizeTool(serverId, tool) {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.trim()) {
        throw rpcError('MCP_TOOL_INVALID', 'MCP tools/list returned a tool without a name');
    }
    const classified = classifyRisk(tool);
    return {
        name: tool.name.slice(0, 200),
        exposedName: exposedName(serverId, tool.name),
        description: typeof tool.description === 'string' ? tool.description.slice(0, 2000) : '',
        inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : {},
        outputSchema: tool.outputSchema && typeof tool.outputSchema === 'object' ? tool.outputSchema : {},
        capabilities: Array.isArray(tool.annotations && tool.annotations.capabilities)
            ? tool.annotations.capabilities.filter((c) => typeof c === 'string').slice(0, 30)
            : [],
        riskLevel: classified.risk,
        readOnly: classified.readOnly,
        destructive: classified.destructive,
        schemaHash: schemaHash({ name: tool.name, inputSchema: tool.inputSchema || {}, outputSchema: tool.outputSchema || {} })
    };
}

function summarizeResult(value) {
    let text;
    try { text = JSON.stringify(value === undefined ? null : value); }
    catch { text = '"[unserializable]"'; }
    if (Buffer.byteLength(text, 'utf8') > MAX_TOOL_RESULT_BYTES) {
        throw rpcError('MCP_RESULT_TOO_LARGE', 'MCP tool result exceeds the 1 MiB limit');
    }
    return value;
}

module.exports = {
    PROTOCOL_VERSION, CLIENT_INFO, MAX_TOOL_RESULT_BYTES,
    rpcError, safeRpcMessage, schemaHash, sanitizeToolName, exposedName,
    classifyRisk, normalizeTool, summarizeResult
};
