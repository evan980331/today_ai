// P9 voice gateway (owner-scoped). Audio is accepted as raw bytes and never saved.
const express = require('express');
const { VoiceService } = require('../services/voice/voiceService');
const { chatLimiter } = require('../middleware/rateLimit');

const AUDIO_TYPES = ['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/ogg', 'audio/webm', 'video/webm', 'application/octet-stream'];

function ownerOf(req, res) {
    const owner = req.user && req.user.username;
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
        res.status(401).json({ error: '未授權：請先登入' });
        return null;
    }
    return owner.trim();
}

function sendError(res, err) {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    res.status(status).json({ error: (err && err.message) || '語音處理失敗', code: err && err.code, providerCode: err && err.providerCode });
}

function createVoiceRouter({ voice = null } = {}) {
    const router = express.Router();
    const service = voice || new VoiceService();

    router.get('/voice/status', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(service.status(owner)); } catch (err) { sendError(res, err); }
    });

    router.get('/voice/providers', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json({ providers: service.providers.list() }); } catch (err) { sendError(res, err); }
    });

    router.put('/voice/config', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.json({ config: service.setConfig(owner, body) });
        } catch (err) { sendError(res, err); }
    });

    router.put('/voice/credential', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.json({ credential: service.setCredential(owner, { provider: body.provider || 'typeless', apiKey: body.apiKey }) });
        } catch (err) { sendError(res, err); }
    });

    router.delete('/voice/credential', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json({ removed: service.removeCredential(owner, req.query.provider || 'typeless') });
        } catch (err) { sendError(res, err); }
    });

    router.post('/voice/transcribe', chatLimiter, express.raw({
        type: AUDIO_TYPES, limit: '26mb'
    }), async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const mimeType = String(req.headers['content-type'] || 'audio/webm').split(';')[0].trim().toLowerCase();
            if (!AUDIO_TYPES.includes(mimeType)) {
                return res.status(400).json({ error: 'unsupported audio content type', code: 'VOICE_FORMAT_UNSUPPORTED' });
            }
            const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
            const result = await service.transcribe({
                ownerId: owner,
                audio,
                mimeType: mimeType === 'application/octet-stream' ? 'audio/webm' : mimeType,
                filename: req.headers['x-comet-filename'] || null,
                language: req.headers['x-comet-language'] || null,
                mode: req.headers['x-comet-mode'] || null,
                source: req.headers['x-comet-source'] || 'api'
            });
            res.json(result);
        } catch (err) { sendError(res, err); }
    });

    router.get('/voice/sessions', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json({ sessions: service.sessions(owner, { limit: 20 }) }); } catch (err) { sendError(res, err); }
    });

    return router;
}

module.exports = { createVoiceRouter, AUDIO_TYPES };
