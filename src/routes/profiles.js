// P4-12 personal profile API. Mounted in src/app.js AFTER authMiddleware —
// owner always comes from the logged-in session (req.user) or the
// x-test-user test header. Client-supplied ownerId is rejected and never
// accepted as authority. Profiles are user data, never instructions; v1
// never injects into any Agent path.
const express = require('express');
const { ProfileService } = require('../services/profileService');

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
    if (req.app && req.app.get && req.app.get('profileService')) {
        return req.app.get('profileService');
    }
    return new ProfileService();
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

router.post('/profiles', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['workspaceId', 'conversationId', 'taskId', 'category', 'key', 'value', 'source', 'explicit', 'confidence', 'metadata']);
        const created = await serviceForTests(req).createProfile({
            ownerId: owner,
            ...scopeFields(src),
            category: src.category,
            key: src.key,
            value: src.value,
            source: src.source,
            explicit: src.explicit,
            confidence: src.confidence,
            metadata: src.metadata
        });
        res.status(201).json(created);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/profiles', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick({ ...(req.query || {}) }, ['workspaceId', 'conversationId', 'taskId', 'category', 'key', 'state', 'limit']);
        const result = await serviceForTests(req).listProfiles({
            ownerId: owner,
            ...scopeFields(src),
            category: src.category ?? null,
            key: src.key ?? null,
            state: src.state ?? null,
            limit: src.limit
        });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/profiles/:profileId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const profile = await serviceForTests(req).getProfile(owner, req.params.profileId);
        res.json(profile);
    } catch (err) {
        sendError(res, err);
    }
});

router.patch('/profiles/:profileId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['value', 'confidence', 'metadata', 'expectedVersion']);
        const { expectedVersion, ...patch } = src;
        const updated = await serviceForTests(req).updateProfile(owner, req.params.profileId, patch, expectedVersion);
        res.json(updated);
    } catch (err) {
        sendError(res, err);
    }
});

function lifecycle(route, method) {
    router.post(`/profiles/:profileId/${route}`, async (req, res) => {
        const owner = ownerOf(req, res);
        if (!owner) return;
        try {
            const src = pick(asObject(req.body), ['expectedVersion']);
            const profile = await serviceForTests(req)[method](owner, req.params.profileId, src.expectedVersion);
            res.json(profile);
        } catch (err) {
            sendError(res, err);
        }
    });
}

lifecycle('archive', 'archiveProfile');
lifecycle('revoke', 'revokeProfile');
lifecycle('restore', 'restoreProfile');

router.post('/profiles/:profileId/replace', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['category', 'key', 'value', 'confidence', 'metadata', 'expectedVersion']);
        const { expectedVersion, ...replacement } = src;
        const result = await serviceForTests(req).replaceProfile(owner, req.params.profileId, replacement, expectedVersion);
        res.status(201).json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/profiles/context', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const src = pick(asObject(req.body), ['workspaceId', 'conversationId', 'taskId', 'category', 'key', 'limit', 'maxChars']);
        const result = await serviceForTests(req).buildProfileContext({
            ownerId: owner,
            ...scopeFields(src),
            category: src.category ?? null,
            key: src.key ?? null,
            limit: src.limit,
            maxChars: src.maxChars
        });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
