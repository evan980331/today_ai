// P5.4.4 Gateway lifecycle helpers: single-instance lock, health file and
// append-only failure log.
//
// These are deliberately dependency-free and side-effect scoped to the files
// the caller passes in. They never stop or kill another process: a stale lock
// is only reported, and only removed when its owner PID is provably gone.
const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_LOCK_FILE = path.resolve(process.cwd(), 'data', 'gateway.lock');
const DEFAULT_HEALTH_FILE = path.resolve(process.cwd(), 'data', 'gateway-health.json');
const DEFAULT_FAILURE_LOG = path.resolve(process.cwd(), 'data', 'gateway-failures.jsonl');
const DEFAULT_HEALTH_MAX_AGE_MS = 45_000;

function ensureDir(filePath) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
}

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // EPERM means the process exists but belongs to another user.
        return error && error.code === 'EPERM';
    }
}

function readJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

function writeJsonAtomic(filePath, value) {
    ensureDir(filePath);
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, filePath);
}

/** Inspect a lock file without changing it. */
function inspectLock(filePath = DEFAULT_LOCK_FILE) {
    const raw = readJson(filePath);
    if (!raw) return { exists: fs.existsSync(filePath), valid: false, alive: false, stale: fs.existsSync(filePath) };
    const alive = isPidAlive(raw.pid);
    return {
        exists: true,
        valid: true,
        pid: raw.pid,
        pidAlive: alive,
        alive,
        stale: !alive,
        startedAt: raw.startedAt || null,
        script: raw.script || null,
        hostname: raw.hostname || null
    };
}

/**
 * Claim the single-instance lock. Re-entrant for the same PID.
 * @returns {{acquired:boolean, holder?:object, reason?:string}}
 */
function acquireLock(filePath = DEFAULT_LOCK_FILE, { pid = process.pid, script = null } = {}) {
    ensureDir(filePath);
    const payload = {
        pid,
        script,
        hostname: os.hostname(),
        startedAt: new Date().toISOString()
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            fs.writeFileSync(filePath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', flag: 'wx' });
            return { acquired: true, holder: payload };
        } catch (error) {
            if (!error || error.code !== 'EEXIST') throw error;
            const state = inspectLock(filePath);
            if (!state.valid) {
                // Unreadable/partial lock from a crashed writer: remove and retry.
                try { fs.unlinkSync(filePath); } catch { /* concurrent removal */ }
                continue;
            }
            if (state.pid === pid) return { acquired: true, holder: payload, reentrant: true };
            if (state.alive) {
                return {
                    acquired: false,
                    reason: 'already_running',
                    holder: {
                        pid: state.pid,
                        startedAt: state.startedAt,
                        script: state.script,
                        hostname: state.hostname
                    }
                };
            }
            // Stale lock (owner process gone): take it over.
            try { fs.unlinkSync(filePath); } catch { /* concurrent removal */ }
        }
    }
    return { acquired: false, reason: 'lock_contended' };
}

/** Release only our own lock; never another process's. */
function releaseLock(filePath = DEFAULT_LOCK_FILE, { pid = process.pid } = {}) {
    const state = inspectLock(filePath);
    if (!state.exists) return { released: false, reason: 'missing' };
    if (state.valid && state.pid !== pid) return { released: false, reason: 'not_owner', holder: state };
    try {
        fs.unlinkSync(filePath);
        return { released: true };
    } catch (error) {
        return { released: false, reason: error && error.code };
    }
}

function writeHealthFile(filePath = DEFAULT_HEALTH_FILE, health = {}) {
    const payload = {
        ...health,
        pid: health.pid || process.pid,
        writtenAt: new Date().toISOString()
    };
    writeJsonAtomic(filePath, payload);
    return payload;
}

/** Read a health snapshot and classify staleness by age. */
function readHealthFile(filePath = DEFAULT_HEALTH_FILE, { maxAgeMs = DEFAULT_HEALTH_MAX_AGE_MS, now = Date.now() } = {}) {
    const health = readJson(filePath);
    if (!health) return { present: false, health: null, ageMs: null, stale: true };
    const written = Date.parse(health.writtenAt || '');
    const ageMs = Number.isFinite(written) ? now - written : null;
    return {
        present: true,
        health,
        ageMs,
        stale: ageMs === null || ageMs > maxAgeMs,
        pidAlive: isPidAlive(health.pid)
    };
}

function appendFailure(filePath = DEFAULT_FAILURE_LOG, entry = {}) {
    ensureDir(filePath);
    const record = {
        at: new Date().toISOString(),
        pid: entry.pid || process.pid,
        type: entry.type || 'gateway_error',
        message: entry.message ? String(entry.message).slice(0, 2000) : null,
        ...entry
    };
    record.at = new Date().toISOString();
    record.pid = entry.pid || process.pid;
    record.type = entry.type || 'gateway_error';
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
}

function readFailures(filePath = DEFAULT_FAILURE_LOG, { limit = 20 } = {}) {
    let text;
    try {
        text = fs.readFileSync(filePath, 'utf8');
    } catch {
        return [];
    }
    const lines = text.split('\n').filter(Boolean);
    const out = [];
    for (const line of lines.slice(-Math.max(1, limit))) {
        try { out.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
    }
    return out;
}

function removeHealthFile(filePath = DEFAULT_HEALTH_FILE) {
    try { fs.unlinkSync(filePath); return true; } catch { return false; }
}

module.exports = {
    DEFAULT_LOCK_FILE,
    DEFAULT_HEALTH_FILE,
    DEFAULT_FAILURE_LOG,
    DEFAULT_HEALTH_MAX_AGE_MS,
    acquireLock,
    releaseLock,
    inspectLock,
    writeHealthFile,
    readHealthFile,
    removeHealthFile,
    appendFailure,
    readFailures,
    isPidAlive
};
