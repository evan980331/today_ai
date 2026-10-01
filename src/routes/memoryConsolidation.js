// P4-9 memory consolidation API. Mounted in src/app.js AFTER
// authMiddleware — owner always comes from the logged-in session (req.user)
// or the x-test-user test header. Client-supplied ownerId is rejected and
// never accepted as authority. No Agent auto-trigger; explicit calls only.
const express = require('express');
const { MemoryConsolidationService } = require('../services/memoryConsolidationService');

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
    if (req.app && req.app.get && req.app.get('memoryConsolidationService')) {
        return req.app.get('memoryConsolidationService');
    }
    return new MemoryConsolidationService();
}

function pickScope(body, { allowDryRun = false, allowMaxSources = false } = {}) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if ('ownerId' in src || 'owner' in src) {
        throw Object.assign(new Error('ownerId must not be supplied by the client'), { status: 400, code: 'MEMORY_FORBIDDEN' });
    }
    const allowed = ['workspaceId', 'conversationId', 'taskId', 'type', 'limit'];
    if (allowDryRun) allowed.push('dryRun');
    if (allowMaxSources) allowed.push('maxSourceMemories');
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'MEMORY_INVALID_METADATA' });
    }
    return {
        workspaceId: src.workspaceId ?? null,
        conversationId: src.conversationId ?? null,
        taskId: src.taskId ?? null,
        type: src.type ?? null,
        limit: src.limit,
        ...(allowMaxSources ? { maxSourceMemories: src.maxSourceMemories } : {}),
        ...(allowDryRun ? { dryRun: src.dryRun } : {})
    };
}

function pickQuery(query) {
    const src = query && typeof query === 'object' ? query : {};
    if ('ownerId' in src || 'owner' in src) {
        throw Object.assign(new Error('ownerId must not be supplied by the client'), { status: 400, code: 'MEMORY_FORBIDDEN' });
    }
    const allowed = ['workspaceId', 'conversationId', 'taskId', 'type', 'limit'];
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'MEMORY_INVALID_METADATA' });
    }
    return {
        workspaceId: src.workspaceId ?? null,
        conversationId: src.conversationId ?? null,
        taskId: src.taskId ?? null,
        type: src.type ?? null,
        limit: src.limit
    };
}

router.get('/memories/consolidate/candidates', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const result = await serviceForTests(req).findConsolidationCandidates({ ownerId: owner, ...pickQuery(req.query) });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/memories/consolidate/preview', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        // Preview is always a dry run, regardless of client flags.
        const picked = pickScope(req.body, { allowDryRun: true, allowMaxSources: true });
        const result = await serviceForTests(req).consolidateMemories({ ownerId: owner, ...picked, dryRun: true });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/memories/consolidate', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const result = await serviceForTests(req).consolidateMemories({
            ownerId: owner,
            ...pickScope(req.body, { allowDryRun: true, allowMaxSources: true })
        });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
