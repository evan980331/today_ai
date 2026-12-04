// Process-wide Discord gateway manager. HTTP health and server startup share
// this instance; starting twice is a no-op and stopping never stops Workers.
const { DiscordGatewayManager } = require('./discordGateway');

let manager = null;

function getGatewayManager() {
    if (!manager) manager = new DiscordGatewayManager({ token: process.env.DISCORD_BOT_TOKEN || '' });
    return manager;
}

async function startGateway({ core = null, transport = null, env = process.env } = {}) {
    const token = env.DISCORD_BOT_TOKEN || '';
    if (!manager) manager = new DiscordGatewayManager({ token, core, transport, env });
    if (!manager.core) manager.core = core;
    if (!manager.transport) manager.transport = transport;
    return manager.start();
}

async function stopGateway() {
    if (manager) await manager.stop();
}

module.exports = { getGatewayManager, startGateway, stopGateway };
