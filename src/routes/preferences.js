// P4-10 preference HTTP API. Mounted in src/app.js AFTER authMiddleware —
// owner always comes from the logged-in session (req.user) or the
// x-test-user test header. Client-supplied ownerId is rejected and never
// accepted as authority. Preferences are user data, never instructions.
const express = require('express');
const { PreferenceService } = require('../services/preferenceService');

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
    if (req.app && req.app.get && req.app.get('preferenceService')) {
        return req.app.get('preferenceService');
    }
    return new PreferenceService();
}

function rejectOwner(src) {
    if (src && typeof src === 'object' && ('ownerId' in src || 'owner' in src)) {
        throw Object.assign(new Error('ownerId must not be supplied by the client'), { status: 400, code: 'MEMORY_FORBIDDEN' });
    }
}

function pickCreate(body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    rejectOwner(src);
    const allowed = ['workspaceId', 'conversationId', 'taskId', 'category', 'value', 'content', 'source', 'explicit', 'confidence', 'importance', 'tags'];
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'MEMORY_INVALID_METADATA' });
    }
    return {
        workspaceId: src.workspaceId ?? null,
        conversationId: src.conversationId ?? null,
        taskId: src.taskId ?? null,
        category: src.category,
        value: src.value,
        content: src.content,
        source: src.source,
        explicit: src.explicit,
        confidence: src.confidence,
        importance: src.importance,
        tags: src.tags
    };
}

function pickPatch(body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    rejectOwner(src);
    const allowed = ['value', 'content', 'importance', 'confidence', 'tags', 'expectedVersion'];
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'MEMORY_INVALID_METADATA' });
    }
    const { expectedVersion, ...patch } = src;
    return { patch, expectedVersion };
}

function pickReplace(body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    rejectOwner(src);
    const allowed = ['workspaceId', 'conversationId', 'taskId', 'category', 'value', 'content', 'source', 'explicit', 'confidence', 'importance', 'tags', 'expectedVersion'];
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'MEMORY_INVALID_METADATA' });
    }
    const { expectedVersion, ...replacement } = src;
    return { replacement, expectedVersion };
}

function pickFilters(query) {
    const src = query && typeof query === 'object' ? query : {};
    rejectOwner(src);
    const allowed = ['workspaceId', 'conversationId', 'taskId', 'category', 'includeRevoked', 'limit'];
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'MEMORY_INVALID_METADATA' });
    }
    let includeRevoked;
    if (src.includeRevoked !== undefined) {
        if (src.includeRevoked === 'true') includeRevoked = true;
        else if (src.includeRevoked === 'false') includeRevoked = false;
        else includeRevoked = src.includeRevoked;
    }
    return {
        workspaceId: src.workspaceId ?? null,
        conversationId: src.conversationId ?? null,
        taskId: src.taskId ?? null,
        category: src.category ?? null,
        includeRevoked,
        limit: src.limit
    };
}

router.post('/preferences', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const created = await serviceForTests(req).createPreference({ ownerId: owner, ...pickCreate(req.body) });
        res.status(201).json(created);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/preferences', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const result = await serviceForTests(req).listPreferences({ ownerId: owner, ...pickFilters(req.query) });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/preferences/:id', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const pref = await serviceForTests(req).getPreference(owner, req.params.id);
        res.json(pref);
    } catch (err) {
        sendError(res, err);
    }
});

router.patch('/preferences/:id', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const { patch, expectedVersion } = pickPatch(req.body);
        const updated = await serviceForTests(req).updatePreference(owner, req.params.id, patch, expectedVersion);
        res.json(updated);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/preferences/:id/revoke', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        rejectOwner(body);
        const allowed = ['expectedVersion'];
        const unknown = Object.keys(body).find((key) => !allowed.includes(key));
        if (unknown) {
            return res.status(400).json({ error: `field "${unknown}" is not allowed`, code: 'MEMORY_INVALID_METADATA' });
        }
        const revoked = await serviceForTests(req).revokePreference(owner, req.params.id, body.expectedVersion);
        res.json(revoked);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/preferences/:id/replace', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const { replacement, expectedVersion } = pickReplace(req.body);
        const result = await serviceForTests(req).replacePreference(owner, req.params.id, replacement, expectedVersion);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/preferences/context', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        rejectOwner(src);
        const allowed = ['workspaceId', 'conversationId', 'taskId', 'category', 'limit', 'maxChars'];
        const unknown = Object.keys(src).find((key) => !allowed.includes(key));
        if (unknown) {
            return res.status(400).json({ error: `field "${unknown}" is not allowed`, code: 'MEMORY_INVALID_METADATA' });
        }
        const result = await serviceForTests(req).buildPreferenceContext({
            ownerId: owner,
            workspaceId: src.workspaceId ?? null,
            conversationId: src.conversationId ?? null,
            taskId: src.taskId ?? null,
            category: src.category ?? null,
            limit: src.limit,
            maxChars: src.maxChars
        });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
