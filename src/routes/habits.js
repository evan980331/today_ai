// P4-11 habit observation API. Mounted in src/app.js AFTER authMiddleware —
// owner always comes from the logged-in session (req.user) or the
// x-test-user test header. Client-supplied ownerId is rejected and never
// accepted as authority. Observations and habits are behavioral data, never
// instructions; v1 never auto-injects into the Agent loop.
const express = require('express');
const { HabitService } = require('../services/habitService');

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
    if (req.app && req.app.get && req.app.get('habitService')) {
        return req.app.get('habitService');
    }
    return new HabitService();
}

function asObject(body) {
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

function rejectOwner(src) {
    if (src && typeof src === 'object' && ('ownerId' in src || 'owner' in src)) {
        throw Object.assign(new Error('ownerId must not be supplied by the client'), { status: 400, code: 'MEMORY_FORBIDDEN' });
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

router.post('/habits/observations', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['workspaceId', 'conversationId', 'taskId', 'category', 'signal', 'value', 'source', 'metadata', 'observedAt']);
        const record = await serviceForTests(req).recordObservation({ ownerId: owner, ...scopeFields(src), category: src.category, signal: src.signal, value: src.value, source: src.source, metadata: src.metadata, observedAt: src.observedAt });
        res.status(201).json(record);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/habits/observations', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick({ ...(req.query || {}) }, ['workspaceId', 'conversationId', 'taskId', 'category', 'signal', 'limit']);
        const result = await serviceForTests(req).listObservations({ ownerId: owner, ...scopeFields(src), category: src.category ?? null, signal: src.signal ?? null, limit: src.limit });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/habits/patterns/detect', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['workspaceId', 'conversationId', 'taskId', 'category', 'minOccurrences']);
        const result = await serviceForTests(req).detectPatterns({ ownerId: owner, ...scopeFields(src), category: src.category ?? null, minOccurrences: src.minOccurrences });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/habits/candidates', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['workspaceId', 'conversationId', 'taskId', 'category', 'minOccurrences']);
        const result = await serviceForTests(req).proposeHabitCandidates({ ownerId: owner, ...scopeFields(src), category: src.category ?? null, minOccurrences: src.minOccurrences });
        res.status(201).json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/habits', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick({ ...(req.query || {}) }, ['workspaceId', 'conversationId', 'taskId', 'category', 'state', 'limit']);
        const result = await serviceForTests(req).listHabits({ ownerId: owner, ...scopeFields(src), category: src.category ?? null, state: src.state ?? null, limit: src.limit });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/habits/:id', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const habit = await serviceForTests(req).getHabit(owner, req.params.id);
        res.json(habit);
    } catch (err) {
        sendError(res, err);
    }
});

function transition(route, method, fromNote) {
    void fromNote;
    router.post(`/habits/:id/${route}`, async (req, res) => {
        const owner = ownerOf(req, res);
        if (!owner) return;
        try {
            const src = pick(asObject(req.body), ['expectedVersion']);
            const habit = await serviceForTests(req)[method](owner, req.params.id, src.expectedVersion);
            res.json(habit);
        } catch (err) {
            sendError(res, err);
        }
    });
}

transition('confirm', 'confirmHabit');
transition('reject', 'rejectHabit');
transition('revoke', 'revokeHabit');
transition('archive', 'archiveHabit');

router.post('/habits/:id/promote', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['category', 'value', 'content', 'source', 'explicit', 'confidence', 'importance', 'tags', 'expectedVersion']);
        const { expectedVersion, ...input } = src;
        const result = await serviceForTests(req).promoteHabitToPreference(owner, req.params.id, input, expectedVersion);
        res.status(201).json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/habits/context', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['workspaceId', 'conversationId', 'taskId', 'category', 'limit', 'maxChars', 'includeCandidates']);
        const result = await serviceForTests(req).buildHabitContext({
            ownerId: owner,
            ...scopeFields(src),
            category: src.category ?? null,
            limit: src.limit,
            maxChars: src.maxChars,
            includeCandidates: src.includeCandidates
        });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
