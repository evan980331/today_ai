// P9 extension compatibility and detached package verification.
const express = require('express');
const { checkCompatibility, MATRIX, CORE_API_VERSION } = require('../services/extensions/compatibility');
const { PackageVerifier } = require('../services/extensions/packageVerifier');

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
    res.status(status).json({ error: (err && err.message) || 'Extension 操作失敗', code: err && err.code });
}

function createExtensionsRouter({ verifier = null } = {}) {
    const router = express.Router();
    const packages = verifier || new PackageVerifier();

    router.get('/extensions/compatibility', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json({
                coreApi: CORE_API_VERSION,
                matrix: MATRIX,
                result: checkCompatibility({
                    version: req.query.version,
                    coreApi: req.query.coreApi || CORE_API_VERSION
                })
            });
        } catch (err) { sendError(res, err); }
    });

    router.post('/extensions/verify-package', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.status(201).json({ package: packages.verify({
                publisher: body.publisher, name: body.name, version: body.version,
                digest: body.digest, signature: body.signature || null,
                publicKey: body.publicKey || null, coreApi: body.coreApi || CORE_API_VERSION
            }) });
        } catch (err) { sendError(res, err); }
    });

    router.get('/extensions/packages', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json({ packages: packages.list({ limit: 20 }) }); } catch (err) { sendError(res, err); }
    });

    return router;
}

module.exports = { createExtensionsRouter };
