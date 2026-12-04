/**
 * P9 Voice Gateway.
 *
 * Audio in, transcript out. The service never imports the Orchestrator, never
 * persists audio, and returns a transcript only after a provider succeeds.
 * Typeless credentials are encrypted through the existing P8 SecretStore.
 */
const { p9RepositoriesFor } = require('../../db/p9Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { SecretStore } = require('../mcp/secretStore');
const { VoiceProviderRegistry } = require('./providerRegistry');
const { MODELS, MIME_TYPES } = require('./typelessProvider');

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const DEFAULT_CONFIG = {
    provider: 'fake',
    model: 'fake-model',
    language: null,
    mode: 'dictate',
    storeTranscript: false,
    enabled: true
};

function voiceError(code, message, status = 400) {
    return Object.assign(new Error(message), { code, status });
}

class VoiceService {
    constructor({ db = null, secretStore = null, providers = null, maxBytes = MAX_AUDIO_BYTES } = {}) {
        this.db = db;
        this.secretStore = secretStore || new SecretStore();
        this.providers = providers || new VoiceProviderRegistry();
        this.maxBytes = maxBytes;
    }

    _repos() { return p9RepositoriesFor(this.db || getSqliteDb()); }

    config(ownerId) {
        return this._repos().voice.getConfig(ownerId) || { ownerId, ...DEFAULT_CONFIG };
    }

    status(ownerId) {
        const config = this.config(ownerId);
        const credential = this._repos().voice.getCredential(ownerId, 'typeless');
        return {
            enabled: config.enabled,
            provider: config.provider,
            model: config.model,
            language: config.language,
            mode: config.mode,
            storeTranscript: !!config.storeTranscript,
            providers: this.providers.list(),
            typeless: {
                configured: !!credential,
                fingerprint: credential ? credential.fingerprint : null,
                models: MODELS.slice(),
                formats: MIME_TYPES.slice(),
                maxBytes: this.maxBytes
            },
            limits: { maxBytes: this.maxBytes, httpOnly: true, streaming: false }
        };
    }

    setConfig(ownerId, { provider, model, language = null, mode = 'dictate', storeTranscript = false, enabled = true } = {}) {
        if (!ownerId) throw voiceError('VOICE_OWNER_REQUIRED', 'owner is required', 401);
        const nextProvider = provider || this.config(ownerId).provider;
        this.providers.get(nextProvider); // 404 for unknown providers
        if (!['dictate', 'task'].includes(mode)) throw voiceError('VOICE_MODE_INVALID', 'mode must be dictate or task');
        let nextModel = model;
        if (nextProvider === 'typeless') {
            nextModel = model || 'typeless-1.0-pro';
            if (!MODELS.includes(nextModel)) throw voiceError('VOICE_MODEL_INVALID', `model must be one of: ${MODELS.join(', ')}`);
        } else {
            nextModel = model || 'fake-model';
        }
        if (language !== null && (typeof language !== 'string' || !/^[A-Za-z-]{2,16}$/.test(language))) {
            throw voiceError('VOICE_LANGUAGE_INVALID', 'language must be an ISO language hint');
        }
        return this._repos().voice.upsertConfig({
            ownerId, provider: nextProvider, model: nextModel,
            language: language || null, mode, storeTranscript: !!storeTranscript, enabled: enabled !== false
        });
    }

    setCredential(ownerId, { provider = 'typeless', apiKey } = {}) {
        if (provider !== 'typeless') throw voiceError('VOICE_PROVIDER_INVALID', 'only typeless accepts an API key', 400);
        if (typeof apiKey !== 'string' || !/^tls_sk_[A-Za-z0-9_-]{8,}$/.test(apiKey)) {
            throw voiceError('VOICE_CREDENTIAL_INVALID', 'Typeless API key must start with tls_sk_', 400);
        }
        const encryptedValue = this.secretStore.encrypt(apiKey);
        const fingerprint = this.secretStore.fingerprint(apiKey);
        const saved = this._repos().voice.upsertCredential({ ownerId, provider, encryptedValue, fingerprint });
        return { provider, fingerprint: saved.fingerprint, configured: true, updatedAt: saved.updatedAt };
    }

    removeCredential(ownerId, provider = 'typeless') {
        return this._repos().voice.removeCredential(ownerId, provider);
    }

    async transcribe({ ownerId, audio, mimeType = 'audio/webm', filename = null, language = null, mode = null, source = null, signal = null } = {}) {
        if (!ownerId) throw voiceError('VOICE_OWNER_REQUIRED', 'owner is required', 401);
        if (!Buffer.isBuffer(audio) || !audio.length) throw voiceError('VOICE_AUDIO_REQUIRED', 'audio is required', 400);
        if (audio.length > this.maxBytes) throw voiceError('VOICE_AUDIO_TOO_LARGE', `audio exceeds ${this.maxBytes} bytes`, 413);
        const config = this.config(ownerId);
        if (!config.enabled) throw voiceError('VOICE_DISABLED', 'voice input is disabled', 409);
        const provider = this.providers.get(config.provider);

        let apiKey = null;
        if (config.provider === 'typeless') {
            const credential = this._repos().voice.getCredential(ownerId, 'typeless');
            if (!credential) throw voiceError('VOICE_CREDENTIAL_REQUIRED', 'Typeless API key is not configured', 409);
            try { apiKey = this.secretStore.decrypt(credential.encrypted_value); }
            catch { throw voiceError('VOICE_CREDENTIAL_UNAVAILABLE', 'Typeless API key could not be decrypted', 409); }
        }

        const session = this._repos().voice.createSession({
            ownerId, provider: config.provider, model: config.model,
            language: language || config.language, source
        });
        try {
            const result = await provider.transcribe({
                audio, mimeType, filename,
                model: config.model,
                language: language || config.language || null,
                apiKey,
                signal
            });
            const store = config.storeTranscript && mode !== 'private';
            return this._repos().voice.finishSession(session.voiceSessionId, {
                status: 'completed',
                transcript: store ? String(result.transcript).slice(0, 20000) : null,
                language: result.language || null,
                durationSeconds: result.durationSeconds,
                errorCode: null
            }) && {
                voiceSessionId: session.voiceSessionId,
                transcript: result.transcript,
                language: result.language || null,
                durationSeconds: result.durationSeconds,
                provider: config.provider,
                model: config.model,
                stored: store,
                mode: mode || config.mode
            };
        } catch (err) {
            this._repos().voice.finishSession(session.voiceSessionId, {
                status: 'failed', transcript: null, language: null,
                durationSeconds: null, errorCode: (err && err.code) || 'VOICE_FAILED'
            });
            throw err;
        }
    }

    sessions(ownerId, options = {}) { return this._repos().voice.listSessions(ownerId, options); }
}

module.exports = { VoiceService, MAX_AUDIO_BYTES, MIME_TYPES };
