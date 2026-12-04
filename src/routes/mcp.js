// P8 MCP & Integration Platform HTTP API.
//
// Mounted after authMiddleware. The owner always comes from the authenticated
// session; owner fields in a request body are rejected. Secret values are
// write-only and are never returned by any endpoint.
const express = require('express');
const { defaultMcpPlatform } = require('../services/mcp/platform');
const { approvalHashFor } = require('../services/mcp/installerService');
const { interpret } = require('../services/mcp/setupAssistant');
const { toHttpStatus } = require('../services/domainErrors');

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function ownerOf(req, res) {
    const owner = req.user && req.user.username;
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
        res.status(401).json({ error: '未授權：請先登入' });
        return null;
    }
    return owner.trim();
}

function rejectOwnerFields(body) {
    if (!body || typeof body !== 'object') return;
    if ('ownerId' in body || 'owner_id' in body || 'owner' in body) {
        throw Object.assign(new Error('owner must not be supplied by the client'), { status: 400, code: 'MCP_FORBIDDEN' });
    }
}

function bodyObject(value) {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw Object.assign(new Error('body must be an object'), { status: 400, code: 'MCP_INVALID_INPUT' });
    }
    return value;
}

function assertId(value, label) {
    if (typeof value !== 'string' || !ID_RE.test(value)) {
        throw Object.assign(new Error(`${label} is invalid`), { status: 400, code: 'MCP_INVALID_INPUT' });
    }
    return value;
}

function safeArgs(value) {
    const args = value === undefined || value === null ? {} : value;
    if (typeof args !== 'object' || Array.isArray(args)) {
        throw Object.assign(new Error('tool arguments must be an object'), { status: 400, code: 'MCP_INVALID_INPUT' });
    }
    const text = JSON.stringify(args);
    if (text.length > 65536) throw Object.assign(new Error('tool arguments are too large'), { status: 400, code: 'MCP_INVALID_INPUT' });
    return args;
}

function sendError(res, err, context) {
    const status = toHttpStatus(err, 500);
    const code = err && typeof err.code === 'string' ? err.code : undefined;
    if (status >= 500) console.error(`[P8 ${context}]`, err && err.message);
    const details = err && err.details && typeof err.details === 'object' ? err.details : undefined;
    res.status(status).json({
        error: status >= 500 ? `MCP ${context} failed` : (err && err.message) || `MCP ${context} failed`,
        ...(code ? { code } : {}),
        ...(details && status < 500 ? { details } : {})
    });
}

function asyncRoute(fn, context = 'operation') {
    return (req, res) => Promise.resolve(fn(req, res)).catch((err) => sendError(res, err, context));
}

function platformFor(req) {
    if (req.app && req.app.get && req.app.get('mcpPlatform')) return req.app.get('mcpPlatform');
    return defaultMcpPlatform();
}

function scopeFrom(body) {
    const nested = body.scope && typeof body.scope === 'object' ? body.scope : {};
    return {
        scopeType: nested.scopeType || body.scopeType || 'owner',
        projectId: nested.projectId || body.projectId || null,
        workspaceId: nested.workspaceId || body.workspaceId || null
    };
}

function createMcpRouter({ platform = null } = {}) {
    const router = express.Router();
    const p = (req) => platform || platformFor(req);

    router.get('/mcp/status', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const svc = p(req);
            res.json({
                ...svc.registry.status(owner),
                servers: svc.registry.list(owner, { limit: 100 })
            });
        } catch (err) { sendError(res, err, 'status'); }
    });

    router.get('/mcp/servers', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const scopeType = req.query.scopeType || null;
            res.json({
                servers: p(req).registry.list(owner, {
                    scopeType,
                    projectId: req.query.projectId || null,
                    workspaceId: req.query.workspaceId || null,
                    status: req.query.status || null,
                    limit: Number(req.query.limit) || 100
                })
            });
        } catch (err) { sendError(res, err, 'servers'); }
    });

    router.get('/mcp/servers/:serverId', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            assertId(req.params.serverId, 'serverId');
            res.json({ server: p(req).registry.view(req.params.serverId, owner) });
        } catch (err) { sendError(res, err, 'server'); }
    });

    router.get('/mcp/servers/:serverId/tools', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const svc = p(req);
            svc.registry.get(req.params.serverId, owner);
            res.json({ tools: svc.catalog.list(req.params.serverId, owner) });
        } catch (err) { sendError(res, err, 'tools'); }
    });

    router.get('/mcp/servers/:serverId/health', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const svc = p(req);
            svc.registry.get(req.params.serverId, owner);
            res.json({ checks: svc.health.list(req.params.serverId, owner, { limit: req.query.limit }) });
        } catch (err) { sendError(res, err, 'health'); }
    });

    router.get('/mcp/servers/:serverId/lifecycle', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const svc = p(req);
            svc.registry.get(req.params.serverId, owner);
            const db = svc.db || require('../db/sqliteDb').getSqliteDb();
            const { p8RepositoriesFor } = require('../db/p8Repositories');
            res.json({ events: p8RepositoriesFor(db).mcpLifecycle.list(req.params.serverId, owner, { limit: req.query.limit }) });
        } catch (err) { sendError(res, err, 'lifecycle'); }
    });

    router.get('/mcp/tools', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json({ tools: p(req).registry.tools(owner, {
                serverId: req.query.serverId || null,
                limit: req.query.limit
            }) });
        } catch (err) { sendError(res, err, 'tool catalog'); }
    });

    router.post('/mcp/discover', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const out = await p(req).installer.discover({
            ownerId: owner, workspaceId: body.workspaceId || null,
            relativePath: body.path || body.relativePath || null
        });
        res.json(out);
    }));

    router.post('/mcp/analyze', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const out = await p(req).installer.analyze({
            ownerId: owner,
            workspaceId: body.workspaceId || null,
            relativePath: body.path || body.relativePath || null,
            manifest: body.manifest || null,
            sourceKind: body.sourceKind || 'manifest',
            scope: scopeFrom(body)
        });
        res.json(out);
    }));

    router.get('/mcp/plans/:planId', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const plan = p(req).installer.getPlan(req.params.planId, owner);
            res.json({ plan: p(req).installer.publicPlan(plan) });
        } catch (err) { sendError(res, err, 'plan'); }
    });

    router.post('/mcp/plans/:planId/install', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const svc = p(req);
        const server = svc.installer.install(req.params.planId, {
            ownerId: owner, approve: body.approve === true,
            approvalHash: body.approvalHash
        });
        let started = false;
        let requiresCredentials = null;
        if (body.start === true) {
            try {
                await svc.lifecycle.start(server.serverId, owner);
                started = true;
            } catch (error) {
                if (error && error.code === 'MCP_CREDENTIALS_REQUIRED') {
                    requiresCredentials = (error.details && error.details.missing) || [];
                } else {
                    throw error;
                }
            }
        }
        res.status(201).json({
            server: svc.registry.view(server.serverId, owner),
            started,
            ...(requiresCredentials ? { requiresCredentials } : {})
        });
    }));

    router.post('/mcp/servers/:serverId/update/analyze', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const out = await p(req).installer.analyzeUpdate({
            serverId: req.params.serverId, ownerId: owner,
            workspaceId: body.workspaceId || null,
            relativePath: body.path || body.relativePath || null,
            manifest: body.manifest || null,
            sourceKind: body.sourceKind || 'manifest'
        });
        res.json({ plan: out });
    }));

    router.post('/mcp/plans/:planId/update', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const server = await p(req).lifecycle.update(req.params.planId, {
            ownerId: owner, approve: body.approve === true, approvalHash: body.approvalHash
        });
        res.json({ server });
    }));

    const lifecycleAction = (action) => asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const svc = p(req);
        let out;
        if (action === 'start') out = await svc.lifecycle.start(req.params.serverId, owner);
        else if (action === 'stop') out = await svc.lifecycle.stop(req.params.serverId, owner);
        else if (action === 'restart') out = await svc.lifecycle.restart(req.params.serverId, owner);
        else if (action === 'enable') out = await svc.lifecycle.enable(req.params.serverId, owner);
        else if (action === 'disable') out = await svc.lifecycle.disable(req.params.serverId, owner);
        else if (action === 'health') out = await svc.lifecycle.health(req.params.serverId, owner);
        else if (action === 'rollback') out = await svc.lifecycle.rollback(req.params.serverId, owner, {
            version: body.version, approve: body.approve === true
        });
        if (action === 'health') res.json({ health: out });
        else res.json({ server: out });
    });

    for (const action of ['start', 'stop', 'restart', 'enable', 'disable', 'health', 'rollback']) {
        router.post(`/mcp/servers/:serverId/${action}`, lifecycleAction(action));
    }

    router.delete('/mcp/servers/:serverId', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const out = await p(req).lifecycle.uninstall(req.params.serverId, owner, {
            confirm: body.confirm || req.query.confirm
        });
        res.json(out);
    }));

    router.get('/mcp/servers/:serverId/credentials', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const svc = p(req);
            svc.registry.get(req.params.serverId, owner);
            res.json({ credentials: svc.credentials.list(req.params.serverId, owner) });
        } catch (err) { sendError(res, err, 'credentials'); }
    });

    router.post('/mcp/servers/:serverId/credentials', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const svc = p(req);
        svc.registry.get(req.params.serverId, owner);
        const out = svc.credentials.set({
            serverId: req.params.serverId, ownerId: owner,
            key: body.key, kind: body.kind || 'api_key', value: body.value,
            scopes: body.scopes, expiresAt: body.expiresAt || null
        });
        res.status(201).json({ credential: out });
    }));

    router.post('/mcp/servers/:serverId/credentials/:credentialId/rotate', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const svc = p(req);
        svc.registry.get(req.params.serverId, owner);
        const current = svc.credentials.get(req.params.credentialId, owner);
        if (!current || current.serverId !== req.params.serverId) {
            throw Object.assign(new Error('credential not found'), { status: 404, code: 'MCP_CREDENTIAL_NOT_FOUND' });
        }
        const out = svc.credentials.rotate(req.params.credentialId, owner, {
            value: body.value, kind: body.kind || null,
            scopes: body.scopes === undefined ? null : body.scopes,
            expiresAt: body.expiresAt === undefined ? undefined : body.expiresAt
        });
        res.json({ credential: out });
    }));

    router.delete('/mcp/servers/:serverId/credentials/:credentialId', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const svc = p(req);
            svc.registry.get(req.params.serverId, owner);
            const current = svc.credentials.get(req.params.credentialId, owner);
            if (!current || current.serverId !== req.params.serverId) {
                throw Object.assign(new Error('credential not found'), { status: 404, code: 'MCP_CREDENTIAL_NOT_FOUND' });
            }
            res.json(svc.credentials.remove(req.params.credentialId, owner));
        } catch (err) { sendError(res, err, 'credential delete'); }
    });

    router.post('/mcp/servers/:serverId/oauth/start', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const svc = p(req);
        const server = svc.registry.get(req.params.serverId, owner);
        if (!server.config || !server.config.oauth) {
            throw Object.assign(new Error('this MCP server has no OAuth configuration'), { status: 400, code: 'MCP_OAUTH_NOT_CONFIGURED' });
        }
        const out = svc.oauth.start({
            serverId: server.serverId, ownerId: owner,
            oauth: server.config.oauth, credentialManager: svc.credentials
        });
        res.json(out);
    }));

    router.get('/mcp/oauth/callback', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const svc = p(req);
        const out = await svc.oauth.complete({
            state: req.query.state, code: req.query.code,
            ownerId: owner, credentialManager: svc.credentials
        });
        res.json({ ok: true, ...out });
    }));

    router.get('/mcp/permissions', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json({ permissions: p(req).registry.permissions(owner, {
                workerId: req.query.workerId || null,
                serverId: req.query.serverId || null,
                limit: req.query.limit
            }) });
        } catch (err) { sendError(res, err, 'permissions'); }
    });

    router.post('/mcp/permissions', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const svc = p(req);
        svc.registry.get(body.serverId, owner);
        const permission = svc.permissions.grant({
            ownerId: owner, workerId: body.workerId, serverId: body.serverId,
            toolName: body.toolName || '*', maxRisk: body.maxRisk || 'write',
            allowed: body.allowed !== false
        });
        res.status(201).json({ permission });
    }));

    router.delete('/mcp/permissions/:permissionId', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const removed = p(req).permissions.revoke(req.params.permissionId, owner);
            if (!removed) throw Object.assign(new Error('permission not found'), { status: 404, code: 'MCP_PERMISSION_NOT_FOUND' });
            res.json({ removed: true });
        } catch (err) { sendError(res, err, 'permission delete'); }
    });

    router.post('/mcp/tools/:toolId/call', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const svc = p(req);
        const tool = svc.catalog.find(req.params.toolId, owner);
        if (!tool) throw Object.assign(new Error('MCP tool not found'), { status: 404, code: 'MCP_TOOL_NOT_FOUND' });
        const server = svc.registry.get(tool.serverId, owner);
        const result = await svc.catalog.execute({
            server, tool,
            args: safeArgs(body.args),
            context: {
                owner, ownerId: owner,
                workerId: body.workerId || null,
                taskId: body.taskId || null,
                approval: body.approval === 'approved' ? { status: 'approved' } : { status: 'not_required' },
                timeoutMs: Number.isInteger(body.timeoutMs) ? body.timeoutMs : null
            }
        });
        res.json(result);
    }));

    router.get('/mcp/audit', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json({ audit: p(req).registry.audit(owner, {
                serverId: req.query.serverId || null,
                limit: req.query.limit
            }) });
        } catch (err) { sendError(res, err, 'audit'); }
    });

    router.post('/mcp/assistant', asyncRoute(async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        const body = bodyObject(req.body); rejectOwnerFields(body);
        const svc = p(req);
        const servers = svc.registry.list(owner, { limit: 100 });
        const out = interpret(body.text, { servers });
        res.json({
            ...out,
            ...(out.intent === 'install' && body.workspaceId ? { workspaceId: body.workspaceId } : {})
        });
    }));

    return router;
}

module.exports = { createMcpRouter, rejectOwnerFields, safeArgs };
