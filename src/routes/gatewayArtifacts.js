// Signed, expiring artifact download. This route is mounted before auth because
// Discord cannot present a browser session; the HMAC token is the capability.
// Every path is re-validated against the owner workspace and traversal is denied.
const express = require('express');
const { ArtifactPresentationService } = require('../services/gateway/artifactService');

function createGatewayArtifactRouter({ artifacts = null, env = process.env } = {}) {
    const router = express.Router();
    const service = artifacts || new ArtifactPresentationService({ env });

    router.get('/download', (req, res) => {
        try {
            const resolved = service.resolveDownload(req.query.token);
            res.setHeader('Content-Type', resolved.artifact.mimeType || 'application/octet-stream');
            res.setHeader('Content-Length', String(resolved.size));
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('Content-Disposition',
                `attachment; filename="${resolved.artifact.relPath.split('/').pop().replace(/["\\r\\n]/g, '_')}"`);
            return res.sendFile(resolved.absolutePath);
        } catch (error) {
            return res.status(error.status || 500).json({ error: error.message, code: error.code });
        }
    });

    return router;
}

module.exports = { createGatewayArtifactRouter };
