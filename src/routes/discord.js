// P5 Discord interaction endpoint. Mounted BEFORE body parsers (raw body is
// required for Ed25519 signature verification). No Bot token is stored here:
// signing uses DISCORD_PUBLIC_KEY, outbound sends use the configured transport.
const express = require('express');
const { GatewayCore } = require('../services/gateway/gatewayCore');
const { verifyDiscordSignature, parseDiscordInteraction, toDiscordResponse } = require('../services/gateway/discordAdapter');
const { getGatewayManager } = require('../services/gateway/gatewayManager');

function createDiscordRouter({ core = null, publicKey = process.env.DISCORD_PUBLIC_KEY || '', logger = console } = {}) {
    const router = express.Router();
    let effectiveCore = core;

    function getCore() {
        if (!effectiveCore) effectiveCore = GatewayCore.default();
        return effectiveCore;
    }

    router.get('/health', (_req, res) => {
        res.json({
            ok: true,
            service: 'today-ai-discord-gateway',
            configured: !!publicKey,
            connection: getGatewayManager().health()
        });
    });

    router.post('/interactions', express.raw({ type: 'application/json' }), async (req, res) => {
        if (!publicKey) {
            // Fail closed: never accept an unsigned interaction.
            return res.status(503).json({ error: 'discord gateway not configured' });
        }
        const raw = req.body;
        if (!Buffer.isBuffer(raw) || raw.length === 0) return res.status(400).json({ error: 'empty body' });
        if (raw.length > 1024 * 1024) return res.status(413).json({ error: 'body too large' });
        if (!verifyDiscordSignature({
            rawBody: raw,
            signature: req.headers['x-signature-ed25519'],
            timestamp: req.headers['x-signature-timestamp'],
            publicKey
        })) {
            return res.status(401).json({ error: 'invalid signature' });
        }

        let payload;
        try { payload = JSON.parse(raw.toString('utf8')); } catch {
            return res.status(400).json({ error: 'invalid json' });
        }
        if (payload.type === 1) return res.json({ type: 1 });
        const event = parseDiscordInteraction(payload);
        if (!event.channelId || !event.userId) {
            return res.status(400).json({ error: 'missing channel or user' });
        }
        try {
            const out = await getCore().handleEvent({
                platform: 'discord',
                guildId: event.guildId,
                channelId: event.channelId,
                userId: event.userId,
                interactionId: event.interactionId,
                command: event.command,
                content: event.options.prompt || '',
                options: event.options
            });
            const text = out.content || (out.ok ? '完成' : out.error || '無法完成');
            return res.json(toDiscordResponse(text, {
                ephemeral: out.code === 'GATEWAY_UNAUTHORIZED',
                embeds: out.embeds, components: out.components
            }));
        } catch (error) {
            if (logger && logger.error) logger.error('[Discord] interaction failed:', error && error.message);
            return res.status(500).json({ error: 'interaction failed' });
        }
    });

    return router;
}

module.exports = { createDiscordRouter };
