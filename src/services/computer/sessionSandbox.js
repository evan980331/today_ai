/**
 * P10 session sandbox and resource limits.
 *
 * This is an explicit, testable isolation boundary — not a claim of a full OS
 * sandbox. What it actually enforces:
 *
 * - concurrency: at most N active sessions per owner;
 * - wall clock: a session deadline; an expired session fails instead of running;
 * - artifact budget: bounded total artifact bytes per session;
 * - per-session directories: own downloads directory and artifact subdirectory;
 * - cleanup: the driver handle is always closed on terminal states;
 * - stale sweep: sessions left `running` past their deadline are marked failed
 *   (crash recovery still requires a resumable checkpoint).
 *
 * What it does NOT provide: a separate OS user, a container, cgroups or memory
 * accounting. Those need host features this process cannot promise, so they are
 * documented as out of scope instead of being implied.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULTS = {
    maxConcurrentSessions: 3,
    maxSessionMs: 15 * 60 * 1000,
    maxSessionSteps: 200,
    maxArtifactBytesPerSession: 32 * 1024 * 1024
};

function sandboxError(code, message, status = 429) {
    return Object.assign(new Error(message), { status, code });
}

class ComputerSessionSandbox {
    constructor({
        maxConcurrentSessions = DEFAULTS.maxConcurrentSessions,
        maxSessionMs = DEFAULTS.maxSessionMs,
        maxSessionSteps = DEFAULTS.maxSessionSteps,
        maxArtifactBytesPerSession = DEFAULTS.maxArtifactBytesPerSession,
        tempRoot = path.join(os.tmpdir(), 'comet-p10-sessions'),
        now = () => Date.now()
    } = {}) {
        this.tempRoot = path.resolve(tempRoot);
        this.maxConcurrentSessions = Math.max(1, Number(maxConcurrentSessions) || DEFAULTS.maxConcurrentSessions);
        this.maxSessionMs = Math.max(1000, Number(maxSessionMs) || DEFAULTS.maxSessionMs);
        this.maxSessionSteps = Math.max(1, Number(maxSessionSteps) || DEFAULTS.maxSessionSteps);
        this.maxArtifactBytesPerSession = Math.max(1, Number(maxArtifactBytesPerSession) || DEFAULTS.maxArtifactBytesPerSession);
        this.now = now;
    }

    describe() {
        return {
            maxConcurrentSessions: this.maxConcurrentSessions,
            maxSessionMs: this.maxSessionMs,
            maxSessionSteps: this.maxSessionSteps,
            maxArtifactBytesPerSession: this.maxArtifactBytesPerSession,
            osSandbox: false,
            note: 'process/context isolation and resource limits only; no OS-level sandbox'
        };
    }

    /** Called before a session row is created. */
    assertCanCreate({ activeSessions = 0 } = {}) {
        if (activeSessions >= this.maxConcurrentSessions) {
            throw sandboxError(
                'COMPUTER_SESSION_LIMIT',
                `already ${activeSessions} active computer sessions (limit ${this.maxConcurrentSessions})`
            );
        }
        return true;
    }

    assertStepBudget({ steps = 0 } = {}) {
        if (steps > this.maxSessionSteps) {
            throw sandboxError('COMPUTER_SESSION_STEPS_EXCEEDED', `step budget ${this.maxSessionSteps} exceeded`, 400);
        }
        return true;
    }

    deadlineFor(session) {
        const started = Date.parse(session.startedAt || session.createdAt || '');
        if (!Number.isFinite(started)) return null;
        return started + this.maxSessionMs;
    }

    /** True when the session has exhausted its wall-clock budget. */
    expired(session) {
        const deadline = this.deadlineFor(session);
        return deadline !== null && this.now() > deadline;
    }

    /** Called before every driver action, so a runaway plan is cut off. */
    assertWithinDeadline(session) {
        if (this.expired(session)) {
            throw sandboxError('COMPUTER_SESSION_TIMEOUT', 'computer session exceeded its time budget', 409);
        }
        return true;
    }

    assertArtifactBudget({ existingBytes = 0, incomingBytes = 0 } = {}) {
        if (existingBytes + incomingBytes > this.maxArtifactBytesPerSession) {
            throw sandboxError(
                'COMPUTER_ARTIFACT_QUOTA',
                `session artifact budget ${this.maxArtifactBytesPerSession} bytes exceeded`,
                413
            );
        }
        return true;
    }

    /** Per-session directory under a base (never caller supplied). */
    directoryFor(baseDir, sessionId) {
        if (typeof sessionId !== 'string' || !/^csess_[0-9a-f]{24}$/.test(sessionId)) {
            throw sandboxError('COMPUTER_SESSION_INVALID', 'session id is invalid', 400);
        }
        return path.join(baseDir, 'sessions', sessionId);
    }

    /** Scoped temp directory for browser downloads and driver scratch files. */
    tempDirectoryFor(sessionId) {
        if (typeof sessionId !== 'string' || !/^csess_[0-9a-f]{24}$/.test(sessionId)) {
            throw sandboxError('COMPUTER_SESSION_INVALID', 'session id is invalid', 400);
        }
        return path.join(this.tempRoot, sessionId);
    }

    /** Remove a session's temp directory. Never touches the artifact store. */
    cleanup(sessionId) {
        if (typeof sessionId !== 'string' || !/^csess_[0-9a-f]{24}$/.test(sessionId)) return false;
        try {
            fs.rmSync(this.tempDirectoryFor(sessionId), { recursive: true, force: true });
            return true;
        } catch {
            return false;
        }
    }
}

module.exports = { ComputerSessionSandbox, sandboxError, DEFAULTS };
