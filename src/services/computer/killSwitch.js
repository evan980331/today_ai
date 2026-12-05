/**
 * P10 kill switch.
 *
 * Two independent stops, both fail-closed:
 * - a process-wide environment switch (`COMET_COMPUTER_KILL_SWITCH=1`) used by an
 *   operator or supervisor to stop all computer use immediately;
 * - a per-owner row an operator can engage from the API/extension.
 *
 * A session may carry its own `kill_switch` flag once it has been stopped, so a
 * resumed session cannot slip past the switch that stopped it.
 */
const { p10RepositoriesFor } = require('../../db/p10Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');

function truthy(value) {
    if (value === true) return true;
    if (typeof value !== 'string') return false;
    return ['1', 'true', 'yes', 'on', 'enabled'].includes(value.trim().toLowerCase());
}

class ComputerKillSwitch {
    constructor({ db = null, env = process.env } = {}) {
        this.db = db;
        this.env = env || {};
    }

    _repos() { return p10RepositoriesFor(this.db || getSqliteDb()); }

    globalEngaged() {
        return truthy(this.env.COMET_COMPUTER_KILL_SWITCH) || truthy(this.env.COMPUTER_USE_KILL_SWITCH);
    }

    state(ownerId) {
        const row = ownerId ? this._repos().computerKillSwitches.get(ownerId) : {
            ownerId: null, engaged: false, reason: null, engagedBy: null, engagedAt: null, updatedAt: null
        };
        const global = this.globalEngaged();
        return {
            ownerId: ownerId || null,
            engaged: global || row.engaged === true,
            global,
            owner: row.engaged === true,
            reason: global ? 'global_kill_switch_engaged' : row.reason,
            engagedBy: row.engagedBy,
            engagedAt: row.engagedAt,
            updatedAt: row.updatedAt
        };
    }

    isEngaged(ownerId) {
        return this.state(ownerId).engaged;
    }

    engage(ownerId, { reason = null, engagedBy = 'operator' } = {}) {
        if (!ownerId) throw Object.assign(new Error('ownerId is required'), { status: 401, code: 'COMPUTER_OWNER_REQUIRED' });
        return this._repos().computerKillSwitches.set({ ownerId, engaged: true, reason: reason || 'operator_engaged', engagedBy });
    }

    disengage(ownerId, { engagedBy = 'operator' } = {}) {
        if (!ownerId) throw Object.assign(new Error('ownerId is required'), { status: 401, code: 'COMPUTER_OWNER_REQUIRED' });
        if (this.globalEngaged()) {
            return {
                ...this.state(ownerId),
                disengaged: false,
                code: 'COMPUTER_GLOBAL_KILL_SWITCH',
                message: 'the process-wide kill switch is engaged; clear the environment variable first'
            };
        }
        const row = this._repos().computerKillSwitches.set({ ownerId, engaged: false, reason: null, engagedBy });
        return { ...row, disengaged: true };
    }
}

module.exports = { ComputerKillSwitch, truthy };
