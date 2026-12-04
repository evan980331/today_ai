// P5.4.4 gateway stability: single-instance lock, health snapshot, failure log
// and the bounded-restart supervisor policy. No Discord connection is opened.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    acquireLock,
    releaseLock,
    inspectLock,
    writeHealthFile,
    readHealthFile,
    appendFailure,
    readFailures
} = require('../src/services/gateway/gatewayLifecycle');
const { GatewaySupervisor } = require('../src/services/gateway/gatewaySupervisor');

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'comet-lifecycle-'));
}

test.describe('P5.4.4 gateway lifecycle', () => {
    test('1. lock is exclusive for live PIDs and re-entrant for the same PID', () => {
        const dir = tempDir();
        const lockFile = path.join(dir, 'gateway.lock');
        const first = acquireLock(lockFile, { pid: process.pid });
        assert.strictEqual(first.acquired, true);
        const same = acquireLock(lockFile, { pid: process.pid });
        assert.strictEqual(same.acquired, true);
        const other = acquireLock(lockFile, { pid: process.pid === 1 ? 2 : 1 });
        assert.strictEqual(other.acquired, false);
        assert.strictEqual(other.reason, 'already_running');
        assert.ok(other.holder.pid);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('2. a stale lock is taken over, a foreign lock is never released', () => {
        const dir = tempDir();
        const lockFile = path.join(dir, 'gateway.lock');
        fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999999, startedAt: '2020-01-01T00:00:00.000Z' }));
        const state = inspectLock(lockFile);
        assert.strictEqual(state.stale, true);
        const acquired = acquireLock(lockFile, { pid: process.pid });
        assert.strictEqual(acquired.acquired, true);
        fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid === 1 ? 2 : 1, startedAt: '2020-01-01T00:00:00.000Z' }));
        const released = releaseLock(lockFile, { pid: process.pid });
        assert.strictEqual(released.released, false);
        assert.strictEqual(released.reason, 'not_owner');
        fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }));
        assert.strictEqual(releaseLock(lockFile, { pid: process.pid }).released, true);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('3. health snapshot round-trips and becomes stale by age', () => {
        const dir = tempDir();
        const healthFile = path.join(dir, 'gateway-health.json');
        writeHealthFile(healthFile, { service: 'project-comet-gateway', state: 'ready', gateway: { connectedAt: 'x' } });
        const fresh = readHealthFile(healthFile);
        assert.strictEqual(fresh.present, true);
        assert.strictEqual(fresh.stale, false);
        assert.strictEqual(fresh.health.state, 'ready');
        assert.ok(fresh.ageMs >= 0);

        fs.writeFileSync(healthFile, JSON.stringify({ writtenAt: '2020-01-01T00:00:00.000Z', state: 'ready' }));
        const old = readHealthFile(healthFile, { now: Date.parse('2026-01-01T00:00:00.000Z') });
        assert.strictEqual(old.stale, true);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('4. failure log is append-only JSONL', () => {
        const dir = tempDir();
        const logFile = path.join(dir, 'failures.jsonl');
        appendFailure(logFile, { type: 'start_failed', message: 'token missing' });
        appendFailure(logFile, { type: 'runtime_error', message: 'socket closed' });
        const entries = readFailures(logFile);
        assert.strictEqual(entries.length, 2);
        assert.strictEqual(entries[1].type, 'runtime_error');
        assert.ok(entries[0].at);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('5. supervisor restarts unexpected exits, stops on clean exit, and respects the budget', () => {
        const events = [];
        const supervisor = new GatewaySupervisor({
            gatewayScript: 'gateway-run.js',
            failureLogPath: null,
            sleep: async () => {},
            logger: { log: () => {} },
            maxRestarts: 3,
            restartWindowMs: 60000,
            now: () => 1000
        });
        assert.strictEqual(supervisor.planRestart({ exitCode: 0 }).restart, false);
        assert.strictEqual(supervisor.planRestart({ exitCode: null, signal: 'SIGTERM' }).restart, false);
        const first = supervisor.planRestart({ exitCode: 1, uptimeMs: 100 });
        assert.strictEqual(first.restart, true);
        assert.strictEqual(first.delayMs, 2000);
        supervisor.planRestart({ exitCode: 1, uptimeMs: 100 });
        supervisor.planRestart({ exitCode: 1, uptimeMs: 100 });
        const exhausted = supervisor.planRestart({ exitCode: 1, uptimeMs: 100 });
        assert.strictEqual(exhausted.restart, false);
        assert.strictEqual(exhausted.reason, 'restart_budget_exhausted');
        assert.deepStrictEqual(events, []);
    });

    test('6. supervisor run loop restarts twice then ends on a clean exit', async () => {
        const exits = [1, 1, 0];
        const spawn = (exec, args, opts) => {
            const handlers = {};
            const child = {
                once(event, handler) { handlers[event] = handler; return child; },
                kill() { return true; }
            };
            setImmediate(() => {
                const code = exits.shift();
                if (handlers.exit) handlers.exit(code, null);
            });
            assert.strictEqual(exec, process.execPath);
            assert.deepStrictEqual(args, ['gateway-run.js']);
            assert.strictEqual(opts.cwd, process.cwd());
            return child;
        };
        const dir = tempDir();
        const supervisor = new GatewaySupervisor({
            gatewayScript: 'gateway-run.js',
            spawn,
            sleep: async () => {},
            logger: { log: () => {} },
            failureLogPath: path.join(dir, 'failures.jsonl'),
            maxRestarts: 5
        });
        const result = await supervisor.run();
        assert.strictEqual(result.restart, false);
        assert.strictEqual(result.reason, 'clean_exit');
        assert.strictEqual(supervisor.runs, 3);
        assert.strictEqual(supervisor.restarts, 2);
        const failures = readFailures(path.join(dir, 'failures.jsonl'));
        assert.strictEqual(failures.filter((f) => f.type === 'gateway_restart').length, 2);
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
