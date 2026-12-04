/**
 * Deterministic Fake STT provider for tests and offline dry runs.
 * It never claims to understand audio: it returns a configured transcript.
 */
class FakeProvider {
    constructor({ transcript = 'fake transcript', language = 'en', durationSeconds = 1, failCode = null } = {}) {
        this.name = 'fake';
        this.transcript = transcript;
        this.language = language;
        this.durationSeconds = durationSeconds;
        this.failCode = failCode;
    }

    async transcribe({ audio, model = 'fake-model' } = {}) {
        if (this.failCode) {
            throw Object.assign(new Error('fake STT failure'), { code: this.failCode, status: 502 });
        }
        if (!Buffer.isBuffer(audio) || audio.length === 0) {
            throw Object.assign(new Error('audio is required'), { code: 'VOICE_AUDIO_REQUIRED', status: 400 });
        }
        return {
            transcript: this.transcript,
            language: this.language,
            durationSeconds: this.durationSeconds,
            requestId: `fake_${audio.length}`,
            usage: { billed_audio_seconds: this.durationSeconds }
        };
    }
}

module.exports = { FakeProvider };
