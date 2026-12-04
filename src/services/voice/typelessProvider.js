/**
 * Typeless External Transcript API provider.
 *
 * Official endpoint: POST https://api.typelessapi.com/v1/transcribe
 * Auth: `Authorization: Token tls_sk_...`
 * Supported audio: wav / ogg / webm, up to 50 MB / 300 seconds.
 *
 * The key is supplied by the Core secret store and never returned or logged.
 * This module only runs server-side.
 */
const TYPELESS_BASE_URL = 'https://api.typelessapi.com';
const MODELS = ['typeless-1.0-lite', 'typeless-1.0-pro', 'typeless-1.0-max'];
const MIME_TYPES = ['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/ogg', 'audio/webm', 'video/webm'];

function voiceError(code, message, status = 502) {
    return Object.assign(new Error(message), { code, status });
}

function filenameFor(mimeType, filename) {
    if (typeof filename === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(filename)) return filename;
    if (mimeType.includes('wav')) return 'audio.wav';
    if (mimeType.includes('ogg')) return 'audio.ogg';
    return 'audio.webm';
}

function mapStatus(status) {
    if (status === 401) return { code: 'VOICE_AUTH_FAILED', status: 401, message: 'Typeless API key is invalid' };
    if (status === 402) return { code: 'VOICE_BALANCE_EMPTY', status: 402, message: 'Typeless account balance is empty' };
    if (status === 403) return { code: 'VOICE_ACCOUNT_SUSPENDED', status: 403, message: 'Typeless account is suspended' };
    if (status === 413) return { code: 'VOICE_AUDIO_TOO_LARGE', status: 413, message: 'Audio exceeds the provider limit' };
    if (status === 429) return { code: 'VOICE_RATE_LIMITED', status: 429, message: 'Typeless rate limit reached' };
    return { code: 'VOICE_PROVIDER_ERROR', status: 502, message: 'Typeless transcription failed' };
}

class TypelessProvider {
    constructor({ fetchImpl = globalThis.fetch, baseUrl = TYPELESS_BASE_URL, timeoutMs = 60000 } = {}) {
        this.name = 'typeless';
        this.fetchImpl = fetchImpl;
        this.baseUrl = String(baseUrl || TYPELESS_BASE_URL).replace(/\/+$/, '');
        this.timeoutMs = timeoutMs;
    }

    static get models() { return MODELS.slice(); }
    static get mimeTypes() { return MIME_TYPES.slice(); }

    async transcribe({ audio, mimeType = 'audio/webm', filename = null, model = 'typeless-1.0-pro', language = null, apiKey, signal = null } = {}) {
        if (!apiKey) throw voiceError('VOICE_CREDENTIAL_REQUIRED', 'Typeless API key is not configured', 409);
        if (!Buffer.isBuffer(audio) || audio.length === 0) throw voiceError('VOICE_AUDIO_REQUIRED', 'audio is required', 400);
        if (!MODELS.includes(model)) throw voiceError('VOICE_MODEL_INVALID', `model must be one of: ${MODELS.join(', ')}`, 400);
        if (!MIME_TYPES.includes(String(mimeType).toLowerCase())) {
            throw voiceError('VOICE_FORMAT_UNSUPPORTED', 'supported audio formats are wav, ogg and webm', 400);
        }

        const form = new FormData();
        const type = String(mimeType).toLowerCase();
        form.append('audio', new Blob([audio], { type }), filenameFor(type, filename));
        form.append('model', model);
        if (language) form.append('language', String(language).slice(0, 16));

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        if (timer.unref) timer.unref();
        const onAbort = () => controller.abort();
        if (signal) {
            if (signal.aborted) { clearTimeout(timer); throw voiceError('VOICE_ABORTED', 'voice request aborted', 499); }
            signal.addEventListener('abort', onAbort, { once: true });
        }

        let response;
        try {
            response = await this.fetchImpl(`${this.baseUrl}/v1/transcribe`, {
                method: 'POST',
                headers: { Authorization: `Token ${apiKey}`, accept: 'application/json' },
                body: form,
                signal: controller.signal
            });
        } catch (err) {
            if (controller.signal.aborted) throw voiceError('VOICE_TIMEOUT', 'Typeless transcription timed out', 504);
            throw voiceError('VOICE_UNAVAILABLE', 'Typeless transcription service is unreachable', 502);
        } finally {
            clearTimeout(timer);
            if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* gone */ } }
        }

        let body = null;
        try { body = await response.json(); } catch { body = null; }
        if (!response.ok) {
            const mapped = mapStatus(response.status);
            const providerCode = body && (body.error && body.error.code || body.code);
            throw Object.assign(voiceError(mapped.code, mapped.message, mapped.status), {
                providerStatus: response.status,
                providerCode: typeof providerCode === 'string' ? providerCode.slice(0, 80) : null
            });
        }
        if (!body || body.status !== 'success' || !body.result || typeof body.result.transcript !== 'string') {
            throw voiceError('VOICE_PROVIDER_INVALID_RESPONSE', 'Typeless returned an invalid transcript', 502);
        }
        return {
            transcript: body.result.transcript.slice(0, 20000),
            language: body.result.detected_language || null,
            durationSeconds: Number.isFinite(body.result.duration_seconds) ? body.result.duration_seconds : null,
            requestId: body.request_id || null,
            usage: body.usage || null
        };
    }
}

module.exports = { TypelessProvider, TYPELESS_BASE_URL, MODELS, MIME_TYPES, voiceError };
