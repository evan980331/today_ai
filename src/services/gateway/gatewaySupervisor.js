// P5.4.4 Gateway supervisor: restart a crashed Gateway with bounded backoff.
//
// The supervisor never starts Express, the LINE connector, Ollama, a model or a
// background worker. It only re-runs `scripts/gateway-run.js` and records why a
// run ended. A clean exit (code 0, or a shutdown signal it forwarded) stops the
// supervisor, so an intentional shutdown is never undone.
const { spawn: defaultSpawn } = require('child_process');
const { appendFailure } = require('./gatewayLifecycle');

const DEFAULTS = {
    backoffBaseMs: 2000,
    backoffMaxMs: 60000,
    stableMs: 60000,
    maxRestarts: 5,
    restartWindowMs: 300000
};

function defaultSleep(ms) {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        if (timer.unref) timer.unref();
    });
}

class GatewaySupervisor {
    constructor({
        gatewayScript,
        execPath = process.execPath,
        cwd = process.cwd(),
        env = process.env,
        spawn = defaultSpawn,
        logger = console,
        failureLogPath = null,
        sleep = defaultSleep,
        now = () => Date.now(),
        ...options
    } = {}) {
        if (!gatewayScript) throw new Error('gatewayScript is required');
        this.gatewayScript = gatewayScript;
        this.execPath = execPath;
        this.cwd = cwd;
        this.env = env;
        this.spawn = spawn;
        this.logger = logger;
        this.failureLogPath = failureLogPath;
        this.sleep = sleep;
        this.now = now;
        this.config = { ...DEFAULTS, ...options };
        this.child = null;
        this.stopping = false;
        this.runs = 0;
        this.restarts = 0;
        this.restartTimes = [];
        this.history = [];
    }

    _log(message, extra = null) {
        if (!this.logger || typeof this.logger.log !== 'function') return;
        const suffix = extra ? ` ${JSON.stringify(extra)}` : '';
        this.logger.log(`[GatewaySupervisor] ${message}${suffix}`);
    }

    _recordFailure(entry) {
        if (!this.failureLogPath) return null;
        try {
            return appendFailure(this.failureLogPath, entry);
        } catch (error) {
            this._log('failure log write failed', { message: error && error.message });
            return null;
        }
    }

    _backoffMs(consecutive) {
        const { backoffBaseMs, backoffMaxMs } = this.config;
        const raw = Math.min(backoffBaseMs * (2 ** Math.max(0, consecutive - 1)), backoffMaxMs);
        return Math.max(0, raw);
    }

    /**
     * Decide whether another run is allowed. Pure so tests can pin the policy.
     */
    planRestart({ exitCode, signal, uptimeMs, stopped = false } = {}) {
        if (stopped) return { restart: false, reason: 'supervisor_stopped' };
        if (signal === 'SIGINT' || signal === 'SIGTERM') return { restart: false, reason: 'shutdown_signal' };
        if (exitCode === 0) return { restart: false, reason: 'clean_exit' };

        const now = this.now();
        const windowStart = now - this.config.restartWindowMs;
        this.restartTimes = this.restartTimes.filter((at) => at >= windowStart);
        // A run that stayed healthy long enough resets the budget.
        if (uptimeMs >= this.config.stableMs) this.restartTimes = [];
        if (this.restartTimes.length >= this.config.maxRestarts) {
            return {
                restart: false,
                reason: 'restart_budget_exhausted',
                restartsInWindow: this.restartTimes.length
            };
        }
        this.restartTimes.push(now);
        return {
            restart: true,
            reason: 'unexpected_exit',
            delayMs: this._backoffMs(this.restartTimes.length),
            restartsInWindow: this.restartTimes.length
        };
    }

    /** Run one child to completion and resolve its exit description. */
    _runOnce() {
        return new Promise((resolve) => {
            const startedAt = this.now();
            let settled = false;
            let child;
            const finish = (result) => {
                if (settled) return;
                settled = true;
                resolve({ ...result, uptimeMs: this.now() - startedAt });
            };
            try {
                child = this.spawn(this.execPath, [this.gatewayScript], {
                    cwd: this.cwd,
                    env: this.env,
                    stdio: 'inherit'
                });
            } catch (error) {
                finish({ exitCode: null, signal: null, error: error.message });
                return;
            }
            this.child = child;
            this.runs += 1;
            if (typeof child.once !== 'function') {
                finish({ exitCode: null, signal: null, error: 'spawned process is not event emittable' });
                return;
            }
            child.once('exit', (code, signal) => {
                this.child = null;
                finish({ exitCode: code, signal: signal || null });
            });
            child.once('error', (error) => {
                this.child = null;
                finish({ exitCode: null, signal: null, error: (error && error.message) || 'spawn error' });
            });
        });
    }

    async run() {
        this.stopping = false;
        let lastExit = null;
        while (!this.stopping) {
            const result = await this._runOnce();
            lastExit = result;
            this.history.push({
                at: new Date(this.now()).toISOString(),
                exitCode: result.exitCode,
                signal: result.signal,
                uptimeMs: result.uptimeMs,
                error: result.error || null
            });
            if (this.history.length > 20) this.history.shift();

            const decision = this.planRestart({
                exitCode: result.exitCode,
                signal: result.signal,
                uptimeMs: result.uptimeMs,
                stopped: this.stopping
            });
            this._log('run exited', {
                exitCode: result.exitCode,
                signal: result.signal,
                uptimeMs: result.uptimeMs,
                error: result.error || null,
                restart: decision.restart,
                reason: decision.reason
            });
            if (!decision.restart) {
                if (decision.reason !== 'clean_exit' && decision.reason !== 'shutdown_signal') {
                    this._recordFailure({
                        type: 'gateway_supervisor_stopped',
                        message: result.error || `gateway exited with ${result.exitCode}`,
                        exitCode: result.exitCode,
                        signal: result.signal,
                        decision
                    });
                }
                return { ...decision, lastExit, runs: this.runs };
            }
            this.restarts += 1;
            this._recordFailure({
                type: 'gateway_restart',
                message: result.error || `gateway exited with ${result.exitCode}`,
                exitCode: result.exitCode,
                signal: result.signal,
                uptimeMs: result.uptimeMs,
                delayMs: decision.delayMs,
                restartsInWindow: decision.restartsInWindow
            });
            if (decision.delayMs > 0) await this.sleep(decision.delayMs);
        }
        return { restart: false, reason: 'supervisor_stopped', lastExit, runs: this.runs };
    }

    /** Stop restarting and forward a shutdown signal to the current child. */
    stop(signal = 'SIGTERM') {
        this.stopping = true;
        const child = this.child;
        if (!child) return false;
        try {
            child.kill(signal);
            return true;
        } catch {
            return false;
        }
    }
}

module.exports = { GatewaySupervisor, DEFAULTS };
