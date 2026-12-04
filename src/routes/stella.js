// P5.9 Stella Chat HTTP API. Mounted after authMiddleware: the owner always
// comes from req.user. No route here calls a model, writes a file or applies a
// Change Proposal; approval remains an explicit human action on the existing
// proposal endpoint.
const express = require('express');
const { StellaChatService } = require('../services/stella/stellaChatService');

const router = express.Router();

function ownerOf(req, res) {
    const owner = req.user && req.user.username;
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
        res.status(401).json({ error: '未授權：請先登入', code: 'OWNER_REQUIRED' });
        return null;
    }
    return owner.trim();
}

function sendError(res, err) {
    const status = err && [400, 401, 403, 404, 409].includes(err.status) ? err.status : 500;
    res.status(status).json({ error: (err && err.message) || '執行失敗', code: err && err.code });
}

function dbOf(req) {
    return (req.app && req.app.get && req.app.get('sqliteDb')) || null;
}

function serviceFor(req) {
    if (req.app && req.app.get && req.app.get('stellaChatService')) return req.app.get('stellaChatService');
    return new StellaChatService({ db: dbOf(req), logger: { warn() {} } });
}

// POST /api/stella/chat
// { message, conversationId?, taskId?, workspaceId?, workerMode?, workerId? }
// workerMode defaults to 'auto'. A named worker is only a *preference*: Core
// still validates it against the registry and runs Model Router, worker policy
// and resource checks, and answers with an explicit reason when it refuses.
router.post('/stella/chat', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const workerMode = body.workerMode === 'manual' ? 'manual' : 'auto';
        if (workerMode === 'manual' && (typeof body.workerId !== 'string' || !body.workerId.trim())) {
            return res.status(400).json({ error: '請選擇 Worker 或改用 Auto', code: 'STELLA_WORKER_REQUIRED' });
        }
        const out = await serviceFor(req).chat({
            ownerId: owner,
            message: body.message,
            conversationId: typeof body.conversationId === 'string' ? body.conversationId : null,
            taskId: typeof body.taskId === 'string' ? body.taskId : null,
            workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : null,
            workerMode,
            workerId: typeof body.workerId === 'string' ? body.workerId : null
        });
        res.json(out);
    } catch (err) {
        sendError(res, err);
    }
});

// GET /api/stella/conversations?limit=30
router.get('/stella/conversations', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const limit = req.query.limit === undefined ? 30 : Number(req.query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            return res.status(400).json({ error: 'limit must be 1-100', code: 'STELLA_LIMIT_INVALID' });
        }
        res.json({ conversations: await serviceFor(req).listConversations(owner, limit) });
    } catch (err) {
        sendError(res, err);
    }
});

// GET /api/stella/conversations/:conversationId/messages?limit=100
router.get('/stella/conversations/:conversationId/messages', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
            return res.status(400).json({ error: 'limit must be 1-200', code: 'STELLA_LIMIT_INVALID' });
        }
        res.json(await serviceFor(req).history({
            ownerId: owner,
            conversationId: req.params.conversationId,
            limit
        }));
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
