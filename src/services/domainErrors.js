/**
 * Today AI Domain Error taxonomy (P1.5)
 *
 * Why: repositories used to return bare `null` for every failure and services
 * each invented their own `{status, code}` shape, so persistence failures were
 * indistinguishable from "not found" and could be swallowed silently.
 *
 * Contract:
 * - `code`    machine-readable, stable, UPPER_SNAKE.
 * - `status`  HTTP status the route layer should emit.
 * - `cause`   optional underlying error (never serialized to clients).
 *
 * Existing services already throw `Object.assign(new Error(msg), {status, code})`.
 * Those stay valid: `isDomainError`/`toHttpStatus` accept both shapes, so this
 * module adds classification without forcing a rewrite of every call site.
 */

const CODES = {
    VALIDATION: 'VALIDATION_ERROR',
    NOT_FOUND: 'NOT_FOUND',
    CONFLICT: 'CONFLICT',
    PERMISSION: 'PERMISSION_DENIED',
    DATABASE: 'DATABASE_ERROR',
    TRANSACTION: 'TRANSACTION_ERROR',
    PERSISTENCE: 'PERSISTENCE_FAILED',
    RECOVERY: 'RECOVERY_ERROR'
};

const DEFAULT_STATUS = {
    [CODES.VALIDATION]: 400,
    [CODES.NOT_FOUND]: 404,
    [CODES.CONFLICT]: 409,
    [CODES.PERMISSION]: 403,
    [CODES.DATABASE]: 500,
    [CODES.TRANSACTION]: 500,
    [CODES.PERSISTENCE]: 500,
    [CODES.RECOVERY]: 500
};

class DomainError extends Error {
    constructor(code, message, { status = null, details = undefined, cause = undefined } = {}) {
        super(message);
        this.name = 'DomainError';
        this.code = code;
        this.status = status || DEFAULT_STATUS[code] || 500;
        if (details !== undefined) this.details = details;
        if (cause !== undefined) this.cause = cause;
    }
}

function validationError(message, details) {
    return new DomainError(CODES.VALIDATION, message, { details });
}

function notFoundError(message, details) {
    return new DomainError(CODES.NOT_FOUND, message, { details });
}

function conflictError(message, details) {
    return new DomainError(CODES.CONFLICT, message, { details });
}

function databaseError(message, cause) {
    return new DomainError(CODES.DATABASE, message, { cause });
}

function transactionError(message, cause) {
    return new DomainError(CODES.TRANSACTION, message, { cause });
}

function persistenceError(message, cause) {
    return new DomainError(CODES.PERSISTENCE, message, { cause });
}

function recoveryError(message, details) {
    return new DomainError(CODES.RECOVERY, message, { details });
}

function isDomainError(err) {
    return !!(err && (err instanceof DomainError || (typeof err.code === 'string' && typeof err.status === 'number')));
}

function toHttpStatus(err, fallback = 500) {
    if (!err) return fallback;
    if (typeof err.status === 'number' && err.status >= 400 && err.status <= 599) return err.status;
    if (err instanceof DomainError) return err.status;
    return fallback;
}

/**
 * Normalize anything thrown by a SQLite/repository call into a DomainError with
 * a client-safe message. SQL text, statements and bind parameters never leave
 * this function.
 */
function asPersistenceError(err, context = 'persistence operation') {
    if (isDomainError(err)) return err;
    // The driver code and the original error stay on `cause` for logs; the
    // client-visible message carries no SQL, statement text or driver detail.
    return persistenceError(`${context} failed`, err);
}

module.exports = {
    CODES,
    DomainError,
    validationError,
    notFoundError,
    conflictError,
    databaseError,
    transactionError,
    persistenceError,
    recoveryError,
    isDomainError,
    toHttpStatus,
    asPersistenceError
};
