'use strict';

/**
 * Kesalahan storage dengan kode stabil (dipakai router, CLI, dan uji).
 *
 * Kode dikelompokkan agar router dapat memetakan ke status HTTP tanpa
 * mencocokkan teks pesan. Pesan selalu Bahasa Indonesia.
 */

class StorageError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** Status HTTP yang disarankan per kode (default 500). */
const HTTP_STATUS = Object.freeze({
  INVALID_ARGUMENT: 400,
  INVALID_TIME: 400,
  INVALID_COLUMN: 400,
  INVALID_SAMPLE: 400,
  INVALID_EVENT: 400,
  INVALID_BACKUP_NAME: 400,
  NOT_FOUND: 404,
  SESSION_NOT_FOUND: 404,
  BACKUP_NOT_FOUND: 404,
  SESSION_EXISTS: 409,
  SESSION_CLOSED: 409,
  SESSION_ALREADY_FINISHED: 409,
  INVALID_TRANSITION: 409,
  BACKUP_IN_PROGRESS: 409,
  DB_NEWER: 409,
  DB_ROLE_MISMATCH: 409,
  DB_READONLY: 409,
  DB_NEEDS_MIGRATION: 409,
  SIM_IN_EXPERIMENT_DB: 422,
  LIVE_IN_SIMULATION_DB: 422,
  DB_UNRECOGNIZED: 422,
  DB_CLOSED: 503,
  QUEUE_OVERFLOW: 503,
  INTEGRITY_FAILED: 500,
  MIGRATION_FAILED: 500,
  BACKUP_FAILED: 500
});

function httpStatusOf(err) {
  return (err && HTTP_STATUS[err.code]) || 500;
}

module.exports = { StorageError, HTTP_STATUS, httpStatusOf };
