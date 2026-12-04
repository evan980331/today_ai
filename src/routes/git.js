// P3-5 Git HTTP API. Mounted in src/app.js AFTER authMiddleware.
//
// All git operations run inside an explicit workspace directory using
// execFile with argument arrays — user input is never interpolated into
// a shell command. Owner/session come from the authenticated request.
const express = require('express');
const gitService = require('../services/gitService');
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
    res.status(status).json({ error: (err && err.message) || 'Git 操作失敗', code });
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

// GET /api/git/status?workspaceId=xxx&sessionId=xxx
router.get('/git/status', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const ws = await resolveWs({ workspaceId: req.query.workspaceId, sessionId: req.query.sessionId, owner });
        const timeoutMs = req.query.timeoutMs ? parseInt(req.query.timeoutMs, 10) : undefined;
        const data = await gitService.status({ workspaceId: ws.workspaceId, sessionId: ws.sessionId, owner, timeoutMs });
        res.json({ workspaceId: ws.workspaceId, ...data });
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/git/diff?workspaceId=xxx&sessionId=xxx&paths=file1,file2
router.get('/git/diff', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const ws = await resolveWs({ workspaceId: req.query.workspaceId, sessionId: req.query.sessionId, owner });
        const timeoutMs = req.query.timeoutMs ? parseInt(req.query.timeoutMs, 10) : undefined;
        let paths = null;
        if (req.query.paths) {
            paths = String(req.query.paths).split(',').filter(Boolean);
        }
        const data = await gitService.diff({ workspaceId: ws.workspaceId, sessionId: ws.sessionId, owner, paths, timeoutMs });
        res.json({ workspaceId: ws.workspaceId, ...data });
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/git/log?workspaceId=xxx&sessionId=xxx&limit=10
router.get('/git/log', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const ws = await resolveWs({ workspaceId: req.query.workspaceId, sessionId: req.query.sessionId, owner });
        const timeoutMs = req.query.timeoutMs ? parseInt(req.query.timeoutMs, 10) : undefined;
        const limit = req.query.limit ? parseInt(req.query.limit, 10) : undefined;
        const data = await gitService.log({ workspaceId: ws.workspaceId, sessionId: ws.sessionId, owner, limit, timeoutMs });
        res.json({ workspaceId: ws.workspaceId, ...data });
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/git/branch?workspaceId=xxx&sessionId=xxx
router.get('/git/branch', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const ws = await resolveWs({ workspaceId: req.query.workspaceId, sessionId: req.query.sessionId, owner });
        const timeoutMs = req.query.timeoutMs ? parseInt(req.query.timeoutMs, 10) : undefined;
        const data = await gitService.branch({ workspaceId: ws.workspaceId, sessionId: ws.sessionId, owner, timeoutMs });
        res.json({ workspaceId: ws.workspaceId, ...data });
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/git/commit { workspaceId?, sessionId, message, author? }
router.post('/git/commit', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const ws = await resolveWs({ workspaceId: body.workspaceId, sessionId: body.sessionId, owner });
        if (typeof body.message !== 'string' || !body.message.trim()) {
            throw Object.assign(new Error('message is required'), { status: 400, code: 'TOOL_INVALID_INPUT' });
        }
        const timeoutMs = body.timeoutMs ? parseInt(body.timeoutMs, 10) : undefined;
        const data = await gitService.commit({ workspaceId: ws.workspaceId, sessionId: ws.sessionId, owner, message: body.message.trim(), author: body.author, timeoutMs });
        res.json({ workspaceId: ws.workspaceId, ...data });
    } catch (e) {
        sendError(res, e);
    }
});

module.exports = router;
