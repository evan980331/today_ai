// P4-13 personalization API. Mounted in src/app.js AFTER authMiddleware —
// owner always comes from the logged-in session (req.user) or the
// x-test-user test header. Client-supplied ownerId is rejected and never
// accepted as authority. Read-only endpoints: personalization never mutates
// any source layer.
const express = require('express');
const { PersonalizationService } = require('../services/personalizationService');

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
    if (req.app && req.app.get && req.app.get('personalizationService')) {
        return req.app.get('personalizationService');
    }
    return new PersonalizationService();
}

function asObject(body) {
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

function rejectOwner(src) {
    if (src && typeof src === 'object' && ('ownerId' in src || 'owner' in src)) {
        throw Object.assign(new Error('ownerId must not be supplied by the client'), { status: 400, code: 'PERSONALIZATION_FORBIDDEN' });
    }
}

function pick(src, allowed) {
    rejectOwner(src);
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'MEMORY_INVALID_METADATA' });
    }
    return src;
}

function scopeFields(src) {
    return {
        workspaceId: src.workspaceId ?? null,
        conversationId: src.conversationId ?? null,
        taskId: src.taskId ?? null
    };
}

router.post('/personalization/context', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['workspaceId', 'conversationId', 'taskId', 'query', 'maxChars', 'includeHabitCandidates']);
        const result = await serviceForTests(req).buildPersonalizationContext({
            ownerId: owner,
            ...scopeFields(src),
            query: src.query,
            maxChars: src.maxChars,
            includeHabitCandidates: src.includeHabitCandidates
        });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/personalization', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick({ ...(req.query || {}) }, ['workspaceId', 'conversationId', 'taskId', 'query', 'includeHabitCandidates']);
        const result = await serviceForTests(req).resolvePersonalization({
            ownerId: owner,
            ...scopeFields(src),
            query: src.query,
            includeHabitCandidates: src.includeHabitCandidates === 'true' ? true : src.includeHabitCandidates === 'false' ? false : src.includeHabitCandidates
        });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/personalization/resolve', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['workspaceId', 'conversationId', 'taskId', 'query', 'includeHabitCandidates']);
        const result = await serviceForTests(req).resolvePersonalization({
            ownerId: owner,
            ...scopeFields(src),
            query: src.query,
            includeHabitCandidates: src.includeHabitCandidates
        });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
