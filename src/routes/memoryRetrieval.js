// P4-8 memory retrieval/context API. Mounted in src/app.js AFTER
// authMiddleware — owner always comes from the logged-in session (req.user)
// or the x-test-user test header. Client-supplied ownerId is never accepted.
const express = require('express');
const { MemoryRetrievalService } = require('../services/memoryRetrievalService');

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
    if (req.app && req.app.get && req.app.get('memoryRetrievalService')) {
        return req.app.get('memoryRetrievalService');
    }
    return new MemoryRetrievalService();
}

function pickBody(body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if ('ownerId' in src || 'owner' in src) {
        throw Object.assign(new Error('ownerId must not be supplied by the client'), { status: 400, code: 'MEMORY_FORBIDDEN' });
    }
    const allowed = ['workspaceId', 'conversationId', 'taskId', 'query', 'limit', 'maxChars'];
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'MEMORY_INVALID_METADATA' });
    }
    return {
        workspaceId: src.workspaceId ?? null,
        conversationId: src.conversationId ?? null,
        taskId: src.taskId ?? null,
        query: src.query ?? '',
        limit: src.limit,
        maxChars: src.maxChars
    };
}

router.post('/memories/retrieve', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const result = await serviceForTests(req).retrieveMemories({ ownerId: owner, ...pickBody(req.body) });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/memories/context', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const result = await serviceForTests(req).buildMemoryContext({ ownerId: owner, ...pickBody(req.body) });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
