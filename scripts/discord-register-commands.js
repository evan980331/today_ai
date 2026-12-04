#!/usr/bin/env node
// P5.5 register the Discord Application Commands for Stella.
//
// Usage:
//   node scripts/discord-register-commands.js            # global commands
//   node scripts/discord-register-commands.js --guild    # DISCORD_BOOTSTRAP_GUILD_ID only
//   node scripts/discord-register-commands.js --dry-run  # print payload, no network
require('dotenv').config({ quiet: true });
const { buildBulkOverwritePayload, registerCommands } = require('../src/services/gateway/discordCommands');

async function main() {
    const args = new Set(process.argv.slice(2));
    const payload = buildBulkOverwritePayload();
    if (args.has('--dry-run')) {
        console.log(JSON.stringify(payload, null, 2));
        return 0;
    }
    const applicationId = process.env.DISCORD_APPLICATION_ID || '';
    const token = process.env.DISCORD_BOT_TOKEN || '';
    const guildId = args.has('--guild') ? (process.env.DISCORD_BOOTSTRAP_GUILD_ID || '') : null;
    if (args.has('--guild') && !guildId) {
        console.error('DISCORD_BOOTSTRAP_GUILD_ID is required with --guild');
        return 1;
    }
    const result = await registerCommands({ applicationId, token, guildId });
    if (!result.ok) {
        console.error(`COMMAND_REGISTRATION_FAILED ${result.error}`);
        return 1;
    }
    const names = (result.commands || []).map((c) => `/${c.name}`);
    console.log(`COMMAND_REGISTRATION_OK scope=${guildId ? `guild:${guildId}` : 'global'} commands=${names.join(', ')}`);
    return 0;
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`COMMAND_REGISTRATION_FAILED ${error && error.message}`);
    process.exitCode = 1;
});
