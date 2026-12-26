'use strict';

/**
 * Galat analisis dengan kode dan status HTTP, agar router dapat menjawab
 * { ok:false, error, code } secara konsisten.
 */
class AnalysisError extends Error {
  /**
   * @param {string} code     kode mesin, mis. 'SESSION_NOT_FOUND'
   * @param {string} message  pesan untuk pengguna (Bahasa Indonesia)
   * @param {number} [status] status HTTP (default 400)
   * @param {object} [details]
   */
  constructor(code, message, status = 400, details) {
    super(message);
    this.name = 'AnalysisError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

module.exports = { AnalysisError };
