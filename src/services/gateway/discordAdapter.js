// P5.5 Discord adapter: signature verification, payload parsing and transports.
// The real REST transport is only used when DISCORD_BOT_TOKEN is configured;
// tests use MockDiscordTransport and no network call is made.
//
// Interaction timing: an Application Command must be acknowledged within 3
// seconds. The transport therefore exposes the deferred-ack flow
// (deferInteraction -> editOriginalInteractionResponse/followupMessage) so the
// gateway can ACK first and run the command afterwards.
const crypto = require('crypto');

const OPTION_ALIASES = {
    task_id: 'taskId',
    worker_id: 'workerId',
    proposal_id: 'proposalId',
    project_id: 'projectId',
    workspace_id: 'workspaceId',
    text: 'prompt'
};

function verifyDiscordSignature({ rawBody, signature, timestamp, publicKey } = {}) {
    if (!publicKey || !signature || !timestamp || !rawBody) return false;
    try {
        const message = Buffer.concat([Buffer.from(String(timestamp)), Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody))]);
        return crypto.verify(null, message, publicKey, Buffer.from(String(signature), 'hex'));
    } catch {
        return false;
    }
}

function optionsToObject(options) {
    const out = {};
    for (const option of Array.isArray(options) ? options : []) {
        if (!option || typeof option.name !== 'string') continue;
        if (Array.isArray(option.options)) {
            out.subcommand = option.name;
            Object.assign(out, optionsToObject(option.options));
        } else {
            const key = OPTION_ALIASES[option.name] || option.name;
            out[key] = option.value;
        }
    }
    return out;
}

function parseDiscordInteraction(payload = {}) {
    const type = payload.type;
    const guildId = payload.guild_id || '';
    const channelId = payload.channel_id || (payload.channel && payload.channel.id) || '';
    const userId = (payload.member && payload.member.user && payload.member.user.id)
        || (payload.user && payload.user.id) || '';
    const data = payload.data || {};
    let command = null;
    let options = {};
    if (type === 2) {
        command = data.name || null;
        options = optionsToObject(data.options);
        if (options.subcommand) {
            command = `${command} ${options.subcommand}`;
            delete options.subcommand;
        }
    } else if (type === 3) {
        const customId = String(data.custom_id || '');
        const [scope, action, id] = customId.split(':');
        if (scope === 'task' && action) {
            command = `task ${action}`;
            if (id) options.taskId = id;
        } else if (scope === 'proposal' && action) {
            command = action === 'view' ? 'proposal' : `proposal ${action}`;
            if (id) options.proposalId = id;
        }
    }
    return {
        type,
        guildId,
        channelId,
        userId,
        interactionId: payload.id || null,
        applicationId: payload.application_id || null,
        command,
        options,
        token: payload.token || null
    };
}

function toDiscordResponse(text, { ephemeral = false, embeds = undefined, components = undefined, type = 4 } = {}) {
    const data = {
        content: String(text || '').slice(0, 2000),
        flags: ephemeral ? 64 : undefined
    };
    if (Array.isArray(embeds) && embeds.length) data.embeds = embeds.slice(0, 10);
    if (Array.isArray(components) && components.length) data.components = components.slice(0, 5);
    return { type, data };
}

class MockDiscordTransport {
    constructor({ failSends = false, failDefer = false, failEditOriginal = false } = {}) {
        this.sent = [];
        this.edited = [];
        this.callbacks = [];
        this.followups = [];
        this.deferred = [];
        this.editedOriginal = [];
        this.failSends = failSends;
        this.failDefer = failDefer;
        this.failEditOriginal = failEditOriginal;
        this.seq = 0;
    }

    async sendMessage({ channelId, content }) {
        if (this.failSends) throw new Error('mock transport unavailable');
        this.seq += 1;
        const id = `msg_${this.seq}`;
        this.sent.push({ id, channelId, content });
        return { id };
    }

    async editMessage({ channelId, messageId, content }) {
        if (this.failSends) throw new Error('mock transport unavailable');
        this.edited.push({ channelId, messageId, content });
        return { id: messageId };
    }

    async sendInteractionCallback({ interactionId, token, response }) {
        this.callbacks.push({ interactionId, token, response });
        return { ok: true };
    }

    async deferInteraction({ interactionId, token, ephemeral = false, component = false }) {
        if (this.failDefer) throw new Error('mock defer unavailable');
        const entry = { interactionId, token, ephemeral, component, type: component ? 6 : 5 };
        this.deferred.push(entry);
        this.callbacks.push({ interactionId, token, response: { type: entry.type, data: ephemeral ? { flags: 64 } : {} } });
        return { ok: true };
    }

    async editOriginalInteractionResponse({ applicationId, token, content, embeds, components }) {
        if (this.failEditOriginal) throw new Error('mock original edit unavailable');
        const entry = { applicationId, token, content, embeds, components };
        this.editedOriginal.push(entry);
        return { ok: true };
    }

    async followupMessage({ applicationId, token, content }) {
        if (this.failSends) throw new Error('mock transport unavailable');
        const entry = { applicationId, token, content };
        this.followups.push(entry);
        return { ok: true };
    }
}

class DiscordRestTransport {
    constructor({ token = process.env.DISCORD_BOT_TOKEN || '', baseUrl = 'https://discord.com/api/v10', fetchImpl = fetch } = {}) {
        this.token = token;
        this.baseUrl = baseUrl.replace(/\/$/, '');
        this.fetch = fetchImpl;
    }

    _headers() {
        if (!this.token) throw new Error('Discord transport is not configured');
        return { authorization: `Bot ${this.token}`, 'content-type': 'application/json' };
    }

    async _request(url, options, attempt = 0) {
        const res = await this.fetch(url, options);
        if (res.status === 429 && attempt < 2) {
            let delay = 1000;
            try { const body = await res.json(); delay = Number(body.retry_after) * 1000 || delay; } catch { /* use default */ }
            await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(delay, 250), 5000)));
            return this._request(url, options, attempt + 1);
        }
        return res;
    }

    async sendMessage({ channelId, content }) {
        const res = await this._request(`${this.baseUrl}/channels/${encodeURIComponent(channelId)}/messages`, {
            method: 'POST', headers: this._headers(), body: JSON.stringify({ content: String(content).slice(0, 2000) })
        });
        if (!res.ok) throw new Error(`Discord send failed (${res.status})`);
        const body = await res.json();
        return { id: body.id };
    }

    async editMessage({ channelId, messageId, content }) {
        const res = await this._request(`${this.baseUrl}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`, {
            method: 'PATCH', headers: this._headers(), body: JSON.stringify({ content: String(content).slice(0, 2000) })
        });
        if (!res.ok) throw new Error(`Discord edit failed (${res.status})`);
        return { id: messageId };
    }

    async sendInteractionCallback({ interactionId, token, response }) {
        if (!token || !interactionId) throw new Error('interaction callback requires id and token');
        const res = await this._request(`${this.baseUrl}/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(token)}/callback`, {
            method: 'POST', headers: this._headers(), body: JSON.stringify(response)
        });
        if (!res.ok) throw new Error(`Discord interaction callback failed (${res.status})`);
        return { ok: true };
    }

    /** ACK within the 3 second window: type 5 (channel message) or 6 (update). */
    async deferInteraction({ interactionId, token, ephemeral = false, component = false }) {
        if (!token || !interactionId) throw new Error('defer requires interaction id and token');
        const response = component
            ? { type: 6 }
            : { type: 5, data: ephemeral ? { flags: 64 } : {} };
        return this.sendInteractionCallback({ interactionId, token, response });
    }

    async editOriginalInteractionResponse({ applicationId, token, content, embeds, components }) {
        if (!applicationId || !token) throw new Error('edit original requires application id and token');
        const data = { content: String(content || '').slice(0, 2000) };
        if (Array.isArray(embeds) && embeds.length) data.embeds = embeds.slice(0, 10);
        if (Array.isArray(components) && components.length) data.components = components.slice(0, 5);
        const res = await this._request(`${this.baseUrl}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(token)}/messages/@original`, {
            method: 'PATCH', headers: this._headers(), body: JSON.stringify(data)
        });
        if (!res.ok) throw new Error(`Discord original edit failed (${res.status})`);
        return { ok: true };
    }

    async followupMessage({ applicationId, token, content, ephemeral = false }) {
        if (!applicationId || !token) throw new Error('followup requires application id and token');
        const res = await this._request(`${this.baseUrl}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(token)}`, {
            method: 'POST',
            headers: this._headers(),
            body: JSON.stringify({ content: String(content || '').slice(0, 2000), flags: ephemeral ? 64 : undefined })
        });
        if (!res.ok) throw new Error(`Discord followup failed (${res.status})`);
        return { ok: true };
    }
}

module.exports = {
    verifyDiscordSignature,
    parseDiscordInteraction,
    toDiscordResponse,
    optionsToObject,
    MockDiscordTransport,
    DiscordRestTransport
};
