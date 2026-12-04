// P3-3 Command execution HTTP API. Mounted in src/app.js AFTER authMiddleware.
//
// Structured input only: { executable, args?, cwd?, timeoutMs?, workspaceId?, sessionId? }.
// No free-text `command` field — that would require a shell parser.
// Owner/session come from the authenticated request, never from the client body.
// All executables pass through commandPolicy allowlist; cwd and path args
// are constrained to the workspace.
const express = require('express');
const commandService = require('../services/commandService');
const { WorkspaceService } = require('../services/workspaceService');

const router = express.Router();

function ownerOf(req, res) {
    const owner = req.user && req.user.username;
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
        res.status(401).json({ error: '未授權：請先登入' });
        return null;
    }
    return owner.trim();
}

function sendError(res, err) {
    const status = err && (err.status === 400 || err.status === 404 || err.status === 409) ? err.status : 500;
    const code = err && typeof err.code === 'string' ? err.code : undefined;
    res.status(status).json({ error: (err && err.message) || '命令執行失敗', code });
}

async function resolveWs({ workspaceId = null, sessionId = null, owner }) {
    const svc = WorkspaceService.default();
    if (workspaceId !== undefined && workspaceId !== null) {
        if (typeof workspaceId !== 'string' || !workspaceId) {
            throw Object.assign(new Error('workspaceId must be a non-empty string'), { status: 400, code: 'TOOL_INVALID_INPUT' });
        }
        return svc.getById(workspaceId, owner);
    }
    if (sessionId !== undefined && sessionId !== null) {
        if (typeof sessionId !== 'string' || !sessionId) {
            throw Object.assign(new Error('sessionId must be a non-empty string'), { status: 400, code: 'TOOL_INVALID_INPUT' });
        }
        return svc.getCurrent(sessionId, owner);
    }
    throw Object.assign(new Error('workspaceId or sessionId is required'), { status: 400, code: 'TOOL_INVALID_INPUT' });
}

// POST /api/command/execute { executable, args?, cwd?, timeoutMs?, workspaceId?, sessionId? }
router.post('/command/execute', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        if (!body.executable || typeof body.executable !== 'string') {
            throw Object.assign(new Error('executable is required'), { status: 400, code: 'TOOL_INVALID_INPUT' });
        }
        const ws = await resolveWs({ workspaceId: body.workspaceId, sessionId: body.sessionId, owner });
        const timeoutMs = body.timeoutMs === undefined || body.timeoutMs === null ? undefined : parseInt(body.timeoutMs, 10);
        const data = await commandService.execute({
            workspaceId: ws.workspaceId,
            sessionId: ws.sessionId,
            owner,
            executable: body.executable,
            args: Array.isArray(body.args) ? body.args : [],
            cwd: body.cwd === undefined || body.cwd === null ? null : body.cwd,
            timeoutMs,
            env: undefined, // never allow custom env injection
            signal: null
        });
        res.json({ workspaceId: ws.workspaceId, ...data });
    } catch (e) {
        sendError(res, e);
    }
});

module.exports = router;
