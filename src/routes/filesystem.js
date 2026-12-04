// P3-2 filesystem HTTP API. Mounted in src/app.js AFTER authMiddleware,
// so every endpoint requires authentication; the owner always comes from
// the logged-in session (req.user) — never from the client body.
//
// All paths are workspace-relative and resolved through the shared
// filesystem sandbox (traversal/symlink protection) + filesystem client
// (fs/promises only, no shell, no delete/move/chmod).
//
// Body/query never carries absolute paths, rootPath, cwd, or env.
const express = require('express');
const { resolveSandboxPath } = require('../services/filesystem/sandbox');
const fsClient = require('../services/filesystem/client');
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
    res.status(status).json({ error: (err && err.message) || '檔案系統操作失敗', code });
}

// Resolve workspaceId or sessionId to a workspace, owner-scoped.
async function resolveWs({ workspaceId = null, sessionId = null, owner, workspaceService = null }) {
    const svc = workspaceService || WorkspaceService.default();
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

// GET /api/filesystem/list?workspaceId=xxx&path=dir
// List a directory inside the workspace (non-recursive).
router.get('/filesystem/list', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const ws = await resolveWs({
            workspaceId: req.query.workspaceId,
            sessionId: req.query.sessionId,
            owner
        });
        const rootReal = await require('fs/promises').realpath(ws.rootPath);
        const relPath = typeof req.query.path === 'string' && req.query.path.trim() ? req.query.path : '.';
        const resolved = await resolveSandboxPath(`${ws.workspaceId}/${relPath}`);
        // Scope back to this workspace: the sandbox root is broader than one workspace.
        const absReal = await require('fs/promises').realpath(resolved.absolutePath).catch(() => resolved.absolutePath);
        const scoped = require('path').relative(rootReal, absReal);
        if ((scoped.startsWith('..') || require('path').isAbsolute(scoped)) && scoped !== '') {
            throw Object.assign(new Error('path escapes the workspace'), { status: 400, code: 'FILESYSTEM_SANDBOX_VIOLATION' });
        }
        const maxEntries = req.query.maxEntries ? parseInt(req.query.maxEntries, 10) : undefined;
        const data = await fsClient.listDir(resolved, { maxEntries });
        res.json({ workspaceId: ws.workspaceId, path: data.path, entries: data.entries, truncated: data.truncated });
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/filesystem/read?workspaceId=xxx&path=file&maxBytes=65536
// Read a UTF-8 text file inside the workspace.
router.get('/filesystem/read', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const ws = await resolveWs({
            workspaceId: req.query.workspaceId,
            sessionId: req.query.sessionId,
            owner
        });
        const rootReal = await require('fs/promises').realpath(ws.rootPath);
        const relPath = typeof req.query.path === 'string' && req.query.path.trim() ? req.query.path : null;
        if (!relPath) {
            throw Object.assign(new Error('path is required'), { status: 400, code: 'TOOL_INVALID_INPUT' });
        }
        const resolved = await resolveSandboxPath(`${ws.workspaceId}/${relPath}`);
        const absReal = await require('fs/promises').realpath(resolved.absolutePath).catch(() => resolved.absolutePath);
        const scoped = require('path').relative(rootReal, absReal);
        if ((scoped.startsWith('..') || require('path').isAbsolute(scoped)) && scoped !== '') {
            throw Object.assign(new Error('path escapes the workspace'), { status: 400, code: 'FILESYSTEM_SANDBOX_VIOLATION' });
        }
        const maxBytes = req.query.maxBytes ? parseInt(req.query.maxBytes, 10) : undefined;
        const data = await fsClient.readFile(resolved, { maxBytes });
        res.json({ workspaceId: ws.workspaceId, ...data });
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/filesystem/write { workspaceId?, sessionId, path, content }
// Write UTF-8 text to a file inside the workspace (atomic temp + rename).
router.post('/filesystem/write', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const ws = await resolveWs({
            workspaceId: body.workspaceId,
            sessionId: body.sessionId,
            owner
        });
        if (typeof body.path !== 'string' || !body.path.trim()) {
            throw Object.assign(new Error('path must be a non-empty string'), { status: 400, code: 'TOOL_INVALID_INPUT' });
        }
        if (typeof body.content !== 'string') {
            throw Object.assign(new Error('content must be a string'), { status: 400, code: 'TOOL_INVALID_INPUT' });
        }
        const rootReal = await require('fs/promises').realpath(ws.rootPath);
        const resolved = await resolveSandboxPath(`${ws.workspaceId}/${body.path}`);
        const absReal = await require('fs/promises').realpath(resolved.absolutePath).catch(() => resolved.absolutePath);
        const scoped = require('path').relative(rootReal, absReal);
        if ((scoped.startsWith('..') || require('path').isAbsolute(scoped)) && scoped !== '') {
            throw Object.assign(new Error('path escapes the workspace'), { status: 400, code: 'FILESYSTEM_SANDBOX_VIOLATION' });
        }
        // Parent chain containment.
        const parent = await resolveSandboxPath(`${ws.workspaceId}/${require('path').posix.dirname(resolved.displayPath)}`);
        const data = await fsClient.writeFile(resolved, { content: body.content });
        res.status(201).json({ workspaceId: ws.workspaceId, ...data });
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/filesystem/mkdir { workspaceId?, sessionId, path }
// Create a directory inside the workspace (recursive, idempotent).
router.post('/filesystem/mkdir', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const ws = await resolveWs({
            workspaceId: body.workspaceId,
            sessionId: body.sessionId,
            owner
        });
        if (typeof body.path !== 'string' || !body.path.trim()) {
            throw Object.assign(new Error('path must be a non-empty string'), { status: 400, code: 'TOOL_INVALID_INPUT' });
        }
        const rootReal = await require('fs/promises').realpath(ws.rootPath);
        const resolved = await resolveSandboxPath(`${ws.workspaceId}/${body.path}`);
        const absReal = await require('fs/promises').realpath(resolved.absolutePath).catch(() => resolved.absolutePath);
        const scoped = require('path').relative(rootReal, absReal);
        if ((scoped.startsWith('..') || require('path').isAbsolute(scoped)) && scoped !== '') {
            throw Object.assign(new Error('path escapes the workspace'), { status: 400, code: 'FILESYSTEM_SANDBOX_VIOLATION' });
        }
        const data = await fsClient.makeDir(resolved);
        res.json({ workspaceId: ws.workspaceId, ...data });
    } catch (e) {
        sendError(res, e);
    }
});

module.exports = router;
