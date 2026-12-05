/**
 * P10 permission guard.
 *
 * This is NOT a second grant store. Every decision is delegated to the P9
 * PermissionBroker, which in turn delegates to the Worker allow-list and the P8
 * MCP permission manager. The guard adds only computer-use policy on top:
 *
 * - kill switch first (fail closed);
 * - domain allow-list for browser navigation;
 * - upload/download path containment;
 * - risk classification (read / write / high) with keyword escalation;
 * - an approval bound to a sha256 fingerprint of the exact action, single-use.
 *
 * An approval is never widened: a changed action, driver or scope produces a
 * different fingerprint and requires a new decision.
 */
const path = require('path');
const {
    normalizeAction, riskOf, isDomainAllowed, fingerprintOf, domainOf, actionError
} = require('./actionSchema');
const { ComputerKillSwitch } = require('./killSwitch');

const COMPUTER_TOOL = 'computer_use';

function pathInside(base, target) {
    if (!base) return false;
    const rel = path.relative(path.resolve(base), path.resolve(target));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

class ComputerPermissionGuard {
    constructor({ db = null, broker = null, killSwitch = null } = {}) {
        this.db = db;
        this.broker = broker;
        this.killSwitch = killSwitch || new ComputerKillSwitch({ db });
    }

    _broker() {
        if (!this.broker) {
            const { PermissionBroker } = require('../permissions/broker');
            const { WorkerRegistry } = require('../worker/workerRegistry');
            // Bind the broker to THIS database: the default WorkerRegistry would
            // otherwise open the real project database.
            this.broker = new PermissionBroker({ db: this.db, workers: new WorkerRegistry({ db: this.db }) });
        }
        return this.broker;
    }

    /** Pure policy check that does not touch the broker. */
    checkPolicy({ action, scope = {} } = {}) {
        if (this.killSwitch.isEngaged(scope.ownerId)) {
            const state = this.killSwitch.state(scope.ownerId);
            return { allowed: false, code: 'COMPUTER_KILL_SWITCH', reason: state.reason, state };
        }
        const url = action.args && action.args.url;
        if (action.kind === 'browser' && url && !isDomainAllowed(url, scope)) {
            return {
                allowed: false,
                code: 'COMPUTER_DOMAIN_NOT_ALLOWED',
                reason: `domain ${domainOf(url) || '?'} is not in this session's allow-list`
            };
        }
        if (action.type === 'browser.upload') {
            const dirs = Array.isArray(scope.uploadDirs) ? scope.uploadDirs : [];
            const file = action.args && action.args.path;
            if (!dirs.length || !dirs.some((dir) => pathInside(dir, file))) {
                return { allowed: false, code: 'COMPUTER_PATH_NOT_ALLOWED', reason: 'upload path is outside the allowed directories' };
            }
        }
        if (action.type === 'browser.download' && !scope.downloadDir) {
            return { allowed: false, code: 'COMPUTER_PATH_NOT_ALLOWED', reason: 'downloads are disabled for this session' };
        }
        return { allowed: true };
    }

    /**
     * Decide one action. Returns
     *   { allowed:true, risk, fingerprint }
     *   { allowed:false, code, pending?:true, requestId?, fingerprint, risk }
     */
    async authorize({ ownerId, workerId, taskId = null, runId = null, sessionId = null, driver = null, action: rawAction, scope = {}, waitMs = 0 } = {}) {
        if (!ownerId) throw actionError('COMPUTER_OWNER_REQUIRED', 'ownerId is required');
        // Accept either a raw plan step or an already-normalized action. Only the
        // normalized shape carries kind+risk+args together.
        const isNormalized = !!(rawAction && rawAction.type
            && typeof rawAction.kind === 'string'
            && typeof rawAction.risk === 'string'
            && rawAction.args && typeof rawAction.args === 'object');
        const action = isNormalized ? rawAction : normalizeAction(rawAction);
        const policy = this.checkPolicy({ action, scope: { ...scope, ownerId } });
        const fingerprint = fingerprintOf({ driver, action, scope });
        const risk = riskOf(action);
        if (!policy.allowed) {
            return { allowed: false, code: policy.code, reason: policy.reason, risk, fingerprint };
        }
        if (!workerId) {
            return { allowed: false, code: 'COMPUTER_WORKER_REQUIRED', reason: 'a Worker allow-list is required', risk, fingerprint };
        }
        const decision = await this._broker().authorize({
            ownerId,
            workerId,
            taskId,
            runId,
            toolName: COMPUTER_TOOL,
            riskLevel: risk,
            context: {
                source: 'computer_use',
                sessionId,
                actionType: action.type,
                target: action.target,
                driver,
                fingerprint,
                ttlMs: scope.approvalTtlMs
            },
            waitMs
        });
        if (decision.allowed) {
            return { allowed: true, risk, fingerprint, reason: decision.reason, requestId: null };
        }
        return {
            allowed: false,
            pending: decision.pending === true,
            requestId: decision.requestId || null,
            risk,
            fingerprint,
            code: decision.pending ? 'COMPUTER_APPROVAL_PENDING' : (decision.reason || 'COMPUTER_PERMISSION_DENIED')
        };
    }

    /**
     * Verify a decision before execution. The broker owns the status; the caller
     * owns the single-use CAS (computer_actions.consumed_at).
     */
    verifyApproval({ requestId, ownerId, fingerprint }) {
        if (!requestId) throw actionError('COMPUTER_APPROVAL_REQUIRED', 'approval request is required');
        const row = this._broker().get(requestId, ownerId);
        if (row.status !== 'approved') {
            return { ok: false, code: row.status === 'expired' ? 'COMPUTER_APPROVAL_EXPIRED' : 'COMPUTER_APPROVAL_NOT_GRANTED', status: row.status };
        }
        const bound = row.context && row.context.fingerprint;
        if (!bound || bound !== fingerprint) {
            return { ok: false, code: 'COMPUTER_APPROVAL_MISMATCH' };
        }
        return { ok: true, requestId };
    }
}

module.exports = { ComputerPermissionGuard, COMPUTER_TOOL, pathInside };
