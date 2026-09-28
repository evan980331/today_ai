// P4-7 memory HTTP API. Mounted in src/app.js AFTER authMiddleware — every
// endpoint requires authentication; the owner always comes from the logged-in
// session (req.user) or the x-test-user test header. Client-supplied ownerId
// is ignored. Soft delete only: DELETE flips status to deleted.
const express = require('express');
const { MemoryService } = require('../services/memoryService');

const router = express.Router();

function ownerOf(req, res) {
    const fromSession = req.user && req.user.username;
    const fromHeader = req.headers && req.headers['x-test-user'];
    const owner = (fromSession || fromHeader || '').toString().trim();
    if (!owner) {
        res.status(401).json({ error: '未授權：請先登入' });
        return null;
    }
    return owner;
}

function sendError(res, err) {
    const status = err && [400, 401, 403, 404, 409].includes(err.status) ? err.status : 500;
    const code = err && typeof err.code === 'string' ? err.code : undefined;
    res.status(status).json({ error: (err && err.message) || '執行失敗', code });
}

function serviceForTests(req) {
    if (req.app && req.app.get && req.app.get('memoryService')) {
        return req.app.get('memoryService');
    }
    return MemoryService.default();
}

router.post('/memories', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const created = await serviceForTests(req).createMemory({
            ownerId: owner,
            workspaceId: body.workspaceId ?? null,
            conversationId: body.conversationId ?? null,
            taskId: body.taskId ?? null,
            type: body.type,
            content: body.content,
            metadata: body.metadata,
            importance: body.importance
        });
        res.status(201).json(created);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/memories', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const q = req.query || {};
        const rows = await serviceForTests(req).listMemories(owner, {
            workspaceId: q.workspaceId,
            conversationId: q.conversationId,
            taskId: q.taskId,
            type: q.type,
            status: q.status,
            limit: q.limit
        });
        res.json({ memories: rows });
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/memories/:memoryId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const row = await serviceForTests(req).getMemory(owner, req.params.memoryId);
        res.json(row);
    } catch (err) {
        sendError(res, err);
    }
});

router.patch('/memories/:memoryId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const allowed = ['type', 'content', 'metadata', 'importance', 'status', 'expectedVersion'];
        const unknown = Object.keys(body).find((k) => !allowed.includes(k));
        if (unknown) {
            return res.status(400).json({ error: `field "${unknown}" is not allowed`, code: 'MEMORY_INVALID_METADATA' });
        }
        const { expectedVersion, ...patch } = body;
        const updated = await serviceForTests(req).updateMemory(owner, req.params.memoryId, patch, expectedVersion);
        res.json(updated);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/memories/:memoryId/archive', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const archived = await serviceForTests(req).archiveMemory(owner, req.params.memoryId, {
            expectedVersion: body.expectedVersion
        });
        res.json(archived);
    } catch (err) {
        sendError(res, err);
    }
});

router.delete('/memories/:memoryId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const query = req.query || {};
        const expectedVersion = body.expectedVersion !== undefined ? body.expectedVersion : query.expectedVersion;
        const result = await serviceForTests(req).deleteMemory(owner, req.params.memoryId, { expectedVersion });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
