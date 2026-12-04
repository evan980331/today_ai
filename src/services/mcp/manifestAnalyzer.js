/**
 * P8 manifest analyzer.
 *
 * Pure, bounded static analysis. It never executes a package manager, README
 * command or MCP server. README findings are suggestions only.
 */
const crypto = require('crypto');
const { assertHttpUrl } = require('./urlPolicy');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/;
const KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const TOKEN_SHAPE = /(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{16,}|ya29\.[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
const SHELL_COMMANDS = new Set(['sh', 'bash', 'zsh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);

function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function hash(value) {
    return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

function slugify(name) {
    return String(name || '').trim().toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

function isCredentialRef(value) {
    return typeof value === 'string' && /^\$\{credential:[A-Za-z][A-Za-z0-9_.-]{0,63}\}$/.test(value);
}

function validateHttpTemplate(template) {
    if (typeof template !== 'string' || template.length > 2000) return false;
    if (/\$\{credential:/.test(template)) {
        // Only a leading scheme plus exactly one credential reference is allowed.
        return /^(Bearer|Basic)\s+\$\{credential:[A-Za-z][A-Za-z0-9_.-]{0,63}\}$/.test(template)
            || /^\$\{credential:[A-Za-z][A-Za-z0-9_.-]{0,63}\}$/.test(template);
    }
    return true;
}

function normalizeCredentialList(list, warnings, serverName) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw Object.assign(new Error(`server ${serverName}: credentials must be an array`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
    const out = [];
    const seen = new Set();
    for (const item of list.slice(0, 30)) {
        if (!item || typeof item !== 'object') throw Object.assign(new Error(`server ${serverName}: credential entry must be an object`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
        const key = String(item.key || '').trim();
        if (!KEY_RE.test(key)) throw Object.assign(new Error(`server ${serverName}: invalid credential key`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
        if (seen.has(key)) continue;
        seen.add(key);
        const kind = ['api_key', 'bearer', 'oauth2'].includes(item.kind) ? item.kind : 'api_key';
        if (item.kind && !['api_key', 'bearer', 'oauth2'].includes(item.kind)) {
            throw Object.assign(new Error(`server ${serverName}: invalid credential kind`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
        }
        out.push({
            key, kind,
            label: typeof item.label === 'string' ? item.label.slice(0, 120) : key,
            required: item.required !== false,
            scopes: Array.isArray(item.scopes) ? item.scopes.filter((s) => typeof s === 'string').slice(0, 30) : []
        });
    }
    return out;
}

function normalizeServer(raw, { index = 0, warnings = [] } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw Object.assign(new Error(`server ${index}: definition must be an object`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
    }
    const name = String(raw.name || raw.id || '').trim();
    if (!NAME_RE.test(name)) throw Object.assign(new Error(`server ${index}: invalid name`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
    const transportRaw = String(raw.transport || (raw.url ? 'streamable_http' : 'stdio')).toLowerCase();
    const transport = ['stdio', 'local'].includes(transportRaw) ? 'stdio'
        : ['streamable_http', 'http', 'streamable-http', 'remote'].includes(transportRaw) ? 'streamable_http'
            : null;
    if (!transport) throw Object.assign(new Error(`server ${name}: unsupported transport`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
    const credentials = normalizeCredentialList(raw.credentials, warnings, name);
    const cfg = {
        name,
        slug: slugify(raw.slug || name),
        description: typeof raw.description === 'string' ? raw.description.slice(0, 1000) : null,
        transport,
        command: null,
        args: [],
        cwd: null,
        url: null,
        env: {},
        headers: {},
        credentials,
        oauth: null,
        capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.filter((c) => typeof c === 'string').slice(0, 50) : [],
        riskLevel: ['read', 'write', 'high'].includes(raw.riskLevel) ? raw.riskLevel : 'write'
    };
    if (!cfg.slug) throw Object.assign(new Error(`server ${name}: name cannot produce a slug`), { status: 400, code: 'MCP_MANIFEST_INVALID' });

    if (transport === 'stdio') {
        const command = String(raw.command || '').trim();
        if (!command || command.length > 256 || /[\u0000-\u001f]/.test(command)) {
            throw Object.assign(new Error(`server ${name}: command is required and must be bounded`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
        }
        const base = command.split(/[\\/]/).pop().toLowerCase();
        if (SHELL_COMMANDS.has(base)) {
            throw Object.assign(new Error(`server ${name}: shell wrappers are not allowed; use an executable and args`), { status: 400, code: 'MCP_MANIFEST_UNSAFE' });
        }
        if (/[;&|`>$]/.test(command)) {
            throw Object.assign(new Error(`server ${name}: command must not contain shell syntax`), { status: 400, code: 'MCP_MANIFEST_UNSAFE' });
        }
        if (/^[A-Za-z]:[\\/]/.test(command) || command.startsWith('/') || command.startsWith('.')) {
            warnings.push({ code: 'ABSOLUTE_COMMAND', message: `${name}: command is an absolute/local path` });
        }
        cfg.command = command;
        const args = raw.args === undefined || raw.args === null ? [] : raw.args;
        if (!Array.isArray(args) || args.length > 50) {
            throw Object.assign(new Error(`server ${name}: args must be an array of at most 50 strings`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
        }
        cfg.args = args.map((arg, i) => {
            if (typeof arg !== 'string' || arg.length > 512 || /[\u0000\r\n]/.test(arg)) {
                throw Object.assign(new Error(`server ${name}: args[${i}] is invalid`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
            }
            if (/(^|[^A-Za-z0-9_.-])[;&|`>$]/.test(arg)) {
                throw Object.assign(new Error(`server ${name}: args[${i}] contains shell syntax`), { status: 400, code: 'MCP_MANIFEST_UNSAFE' });
            }
            return arg;
        });
        const npx = /(^|[\\/])npx(\.cmd)?$/i.test(command);
        if (npx && cfg.args.includes('-y')) {
            const pkg = cfg.args.find((a) => !a.startsWith('-'));
            warnings.push({
                code: 'UNPINNED_PACKAGE',
                message: pkg && !/@\d+(\.\d+)*$/.test(pkg)
                    ? `${name}: npx package "${pkg}" is not version-pinned`
                    : `${name}: npx will download/run a package on first start`
            });
        }
        if (raw.cwd !== undefined && raw.cwd !== null) {
            const cwd = String(raw.cwd);
            if (cwd.length > 500 || cwd.includes('\u0000') || cwd.startsWith('/') || /^[A-Za-z]:/.test(cwd) || cwd.split(/[\\/]/).includes('..')) {
                throw Object.assign(new Error(`server ${name}: cwd must stay inside the workspace`), { status: 400, code: 'MCP_MANIFEST_UNSAFE' });
            }
            cfg.cwd = cwd;
        }
        const env = raw.env === undefined ? raw.environment : raw.env;
        if (env !== undefined && env !== null) {
            if (typeof env !== 'object' || Array.isArray(env)) throw Object.assign(new Error(`server ${name}: env must be an object`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
            for (const [key, value] of Object.entries(env).slice(0, 50)) {
                if (!KEY_RE.test(key)) throw Object.assign(new Error(`server ${name}: invalid env key`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
                if (TOKEN_SHAPE.test(String(value))) throw Object.assign(new Error(`server ${name}: literal secret in env is forbidden`), { status: 400, code: 'MCP_MANIFEST_SECRET' });
                if (!isCredentialRef(value)) {
                    throw Object.assign(new Error(`server ${name}: env ${key} must use \${credential:KEY}`), { status: 400, code: 'MCP_MANIFEST_SECRET' });
                }
                cfg.env[key] = value;
            }
        }
    } else {
        const url = assertHttpUrl(raw.url, { label: `server ${name} url` });
        cfg.url = url;
        const host = new URL(url).hostname;
        warnings.push({ code: 'REMOTE_ENDPOINT', message: `${name}: connects to ${host}` });
        if (raw.headers !== undefined && raw.headers !== null) {
            if (typeof raw.headers !== 'object' || Array.isArray(raw.headers)) throw Object.assign(new Error(`server ${name}: headers must be an object`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
            for (const [key, value] of Object.entries(raw.headers).slice(0, 30)) {
                if (!/^[A-Za-z0-9-]{1,100}$/.test(key)) throw Object.assign(new Error(`server ${name}: invalid header name`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
                if (TOKEN_SHAPE.test(String(value))) throw Object.assign(new Error(`server ${name}: literal secret in headers is forbidden`), { status: 400, code: 'MCP_MANIFEST_SECRET' });
                if (!validateHttpTemplate(value)) throw Object.assign(new Error(`server ${name}: header ${key} has an invalid credential template`), { status: 400, code: 'MCP_MANIFEST_SECRET' });
                cfg.headers[key] = value;
            }
        }
    }

    if (raw.oauth !== undefined && raw.oauth !== null) {
        if (transport !== 'streamable_http') {
            warnings.push({ code: 'OAUTH_ON_STDIO', message: `${name}: OAuth is configured but transport is stdio` });
        }
        const oauth = raw.oauth;
        if (typeof oauth !== 'object' || Array.isArray(oauth)) throw Object.assign(new Error(`server ${name}: oauth must be an object`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
        cfg.oauth = {
            authorizationUrl: assertHttpUrl(oauth.authorizationUrl, { label: `server ${name} oauth.authorizationUrl` }),
            tokenUrl: assertHttpUrl(oauth.tokenUrl, { label: `server ${name} oauth.tokenUrl` }),
            clientId: String(oauth.clientId || '').slice(0, 500),
            clientSecretKey: oauth.clientSecretKey ? String(oauth.clientSecretKey) : null,
            credentialKey: oauth.credentialKey || 'oauth',
            scopes: Array.isArray(oauth.scopes) ? oauth.scopes.filter((s) => typeof s === 'string').slice(0, 50) : []
        };
        if (!cfg.oauth.clientId) throw Object.assign(new Error(`server ${name}: oauth.clientId is required`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
        if (cfg.oauth.clientSecretKey && !KEY_RE.test(cfg.oauth.clientSecretKey)) throw Object.assign(new Error(`server ${name}: oauth.clientSecretKey is invalid`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
    }

    const serialized = JSON.stringify(cfg);
    if (TOKEN_SHAPE.test(serialized)) throw Object.assign(new Error(`server ${name}: manifest contains a literal secret`), { status: 400, code: 'MCP_MANIFEST_SECRET' });
    return cfg;
}

function normalizeManifest(raw, { sourceKind = 'manifest', sourcePath = null } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw Object.assign(new Error('manifest must be an object'), { status: 400, code: 'MCP_MANIFEST_INVALID' });
    }
    const warnings = [];
    let rawServers;
    let readme = null;
    if (sourceKind === 'mcp_json' || (raw.mcpServers && !raw.servers)) {
        rawServers = Object.entries(raw.mcpServers || {}).map(([name, value]) => ({ name, ...(value || {}) }));
        warnings.push({ code: 'MCP_JSON_CONVERTED', message: '.mcp.json uses command/env placeholders; review the generated config' });
    } else {
        rawServers = raw.servers;
        if (raw.readme && typeof raw.readme === 'string') readme = raw.readme.slice(0, 50000);
    }
    if (!Array.isArray(rawServers) || !rawServers.length) {
        throw Object.assign(new Error('manifest must contain at least one server'), { status: 400, code: 'MCP_MANIFEST_EMPTY' });
    }
    if (rawServers.length > 30) throw Object.assign(new Error('manifest may contain at most 30 servers'), { status: 400, code: 'MCP_MANIFEST_TOO_LARGE' });
    const servers = [];
    const names = new Set();
    rawServers.forEach((srv, index) => {
        const cfg = normalizeServer(srv, { index, warnings });
        if (names.has(cfg.slug)) throw Object.assign(new Error(`duplicate server slug: ${cfg.slug}`), { status: 400, code: 'MCP_MANIFEST_DUPLICATE' });
        names.add(cfg.slug);
        servers.push(cfg);
    });
    return {
        sourceKind,
        sourcePath,
        manifestHash: hash({ servers }),
        readme,
        readmeSuggestions: readme ? extractReadmeSuggestions(readme) : [],
        warnings,
        servers
    };
}

function extractReadmeSuggestions(text) {
    const out = [];
    const seen = new Set();
    const re = /```[^\n]*\n([\s\S]*?)```/g;
    let match;
    while ((match = re.exec(String(text || ''))) && out.length < 10) {
        for (const line of match[1].split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!/^(npx|uvx|node|python|docker)\s+/.test(trimmed)) continue;
            if (trimmed.length > 300 || TOKEN_SHAPE.test(trimmed)) continue;
            if (seen.has(trimmed)) continue;
            seen.add(trimmed);
            out.push({ command: trimmed, trusted: false, note: 'README suggestion only; not executed' });
        }
    }
    return out;
}

module.exports = {
    normalizeManifest, normalizeServer, extractReadmeSuggestions,
    stableStringify, hash, slugify, TOKEN_SHAPE, KEY_RE
};
