/**
 * P8 local secret store.
 *
 * AES-256-GCM at rest. The data key is NEVER stored in SQLite:
 * - MCP_SECRET_KEY (64 hex chars or base64 of 32 bytes) when provided;
 * - otherwise a per-install key file under data/ with mode 0600.
 *
 * This is a Core secret store, not an OS keychain. It protects database dumps
 * and accidental sync, but a process running as the same OS user can read the
 * key file. Never log plaintext, ciphertext or the key.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KEY_BYTES = 32;
const VERSION = 'v1';

function defaultKeyFile() {
    return path.join(process.cwd(), 'data', 'mcp-secrets.key');
}

function parseKey(raw, label) {
    const text = String(raw || '').trim();
    if (!text) throw Object.assign(new Error(`${label} is empty`), { code: 'MCP_SECRET_KEY_INVALID' });
    let key = null;
    if (/^[0-9a-fA-F]{64}$/.test(text)) key = Buffer.from(text, 'hex');
    else {
        try {
            const buf = Buffer.from(text, 'base64');
            if (buf.length === KEY_BYTES) key = buf;
        } catch { /* fall through */ }
    }
    if (!key || key.length !== KEY_BYTES) {
        throw Object.assign(new Error(`${label} must be 32 bytes (64 hex or base64)`), { code: 'MCP_SECRET_KEY_INVALID' });
    }
    return key;
}

class SecretStore {
    constructor({ keyFile = null, env = process.env } = {}) {
        this.keyFile = keyFile || defaultKeyFile();
        this.env = env || process.env;
        this._cache = null;
    }

    _loadOrCreateKey() {
        if (this._cache) return this._cache;
        const fromEnv = this.env && this.env.MCP_SECRET_KEY;
        if (fromEnv) {
            this._cache = parseKey(fromEnv, 'MCP_SECRET_KEY');
            return this._cache;
        }
        try {
            const existing = fs.readFileSync(this.keyFile, 'utf8');
            this._cache = parseKey(existing, 'MCP secret key file');
            return this._cache;
        } catch (err) {
            if (err && err.code === 'MCP_SECRET_KEY_INVALID') throw err;
            if (err && err.code !== 'ENOENT') {
                throw Object.assign(new Error('MCP secret key file could not be read'), { code: 'MCP_SECRET_STORE_UNAVAILABLE' });
            }
        }
        fs.mkdirSync(path.dirname(this.keyFile), { recursive: true, mode: 0o700 });
        const key = crypto.randomBytes(KEY_BYTES);
        fs.writeFileSync(this.keyFile, key.toString('hex'), { mode: 0o600, flag: 'wx' });
        try { fs.chmodSync(this.keyFile, 0o600); } catch { /* Windows ACL is not POSIX mode */ }
        this._cache = key;
        return key;
    }

    encrypt(plaintext) {
        if (typeof plaintext !== 'string' || !plaintext) {
            throw Object.assign(new Error('credential value must be a non-empty string'), { code: 'MCP_CREDENTIAL_INVALID' });
        }
        const key = this._loadOrCreateKey();
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
    }

    decrypt(payload) {
        if (typeof payload !== 'string') throw Object.assign(new Error('credential is unavailable'), { code: 'MCP_CREDENTIAL_UNAVAILABLE' });
        const parts = payload.split(':');
        if (parts.length !== 4 || parts[0] !== VERSION) {
            throw Object.assign(new Error('credential format is invalid'), { code: 'MCP_CREDENTIAL_UNAVAILABLE' });
        }
        try {
            const key = this._loadOrCreateKey();
            const iv = Buffer.from(parts[1], 'base64');
            const tag = Buffer.from(parts[2], 'base64');
            const ciphertext = Buffer.from(parts[3], 'base64');
            if (iv.length !== 12 || tag.length !== 16) throw new Error('bad envelope');
            const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
            decipher.setAuthTag(tag);
            return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        } catch (err) {
            if (err && err.code === 'MCP_CREDENTIAL_UNAVAILABLE') throw err;
            throw Object.assign(new Error('credential could not be decrypted'), { code: 'MCP_CREDENTIAL_UNAVAILABLE', cause: err });
        }
    }

    fingerprint(plaintext) {
        return crypto.createHash('sha256').update(String(plaintext)).digest('hex').slice(0, 16);
    }
}

function redactSecrets(text, secrets = []) {
    let out = String(text === undefined || text === null ? '' : text);
    for (const secret of secrets) {
        if (typeof secret !== 'string' || !secret) continue;
        out = out.split(secret).join('[REDACTED]');
    }
    // Common token shapes are redacted even when the exact value is unknown.
    out = out
        .replace(/gh[pousr]_[A-Za-z0-9_]{10,}/g, '[REDACTED]')
        .replace(/github_pat_[A-Za-z0-9_]{10,}/g, '[REDACTED]')
        .replace(/xox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]')
        .replace(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
        .replace(/ya29\.[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
        .replace(/Bearer\s+[A-Za-z0-9._~+\/=-]{16,}/gi, 'Bearer [REDACTED]');
    return out.slice(0, 4000);
}

module.exports = { SecretStore, defaultKeyFile, parseKey, redactSecrets, KEY_BYTES };
