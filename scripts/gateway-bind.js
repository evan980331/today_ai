#!/usr/bin/env node
require('dotenv').config({ quiet: true });
// P5.2 operator CLI for Discord/LINE bindings. No token is read or printed.
// Usage:
//   node scripts/gateway-bind.js bootstrap
//   node scripts/gateway-bind.js list
//   node scripts/gateway-bind.js create --channel=... --user=* --owner=... --project=... --workspace=... [--role=owner|viewer]
//   node scripts/gateway-bind.js revoke --id=bind_...
//   node scripts/gateway-bind.js audit
const { GatewayBindingAdminService } = require('../src/services/gateway/bindingAdminService');

function args(argv) {
    const out = {};
    for (const raw of argv) {
        if (!raw.startsWith('--')) continue;
        const [key, ...rest] = raw.slice(2).split('=');
        out[key] = rest.join('=');
    }
    return out;
}

async function main() {
    const [command, ...rest] = process.argv.slice(2);
    const opts = args(rest);
    const service = new GatewayBindingAdminService();
    const actor = process.env.GATEWAY_ADMIN_ACTOR || 'gateway-cli';

    if (command === 'bootstrap') {
        console.log(JSON.stringify(service.bootstrap({ actorId: actor }), null, 2));
        return;
    }
    if (command === 'list') {
        console.log(JSON.stringify(service.list({ platform: opts.platform || null }), null, 2));
        return;
    }
    if (command === 'audit') {
        console.log(JSON.stringify(service.auditList({ actorId: opts.actor || null, limit: opts.limit }), null, 2));
        return;
    }
    if (command === 'create') {
        const binding = service.create({
            actorId: actor,
            platform: opts.platform || 'discord',
            guildId: opts.guild || '',
            channelId: opts.channel,
            userId: opts.user || '*',
            ownerId: opts.owner,
            projectId: opts.project,
            workspaceId: opts.workspace,
            role: opts.role || 'viewer'
        });
        console.log(JSON.stringify(binding, null, 2));
        return;
    }
    if (command === 'update') {
        console.log(JSON.stringify(service.update({
            actorId: actor,
            bindingId: opts.id,
            role: opts.role === undefined ? null : opts.role,
            enabled: opts.enabled === undefined ? null : opts.enabled === 'true',
            workspaceId: opts.workspace === undefined ? null : opts.workspace
        }), null, 2));
        return;
    }
    if (command === 'revoke') {
        console.log(JSON.stringify(service.revoke({ actorId: actor, bindingId: opts.id }), null, 2));
        return;
    }
    console.error('Commands: bootstrap | list | create | update | revoke | audit');
    process.exitCode = 2;
}

main().catch((error) => {
    console.error(JSON.stringify({ error: error.message, code: error.code || null }));
    process.exitCode = 1;
});
