'use strict';

/**
 * Fake database in-memory yang mematuhi API TelemetryDatabase (§6b) yang
 * dipakai AnalysisService: getSession, getSessionSamples,
 * iterateSessionSamples, countSessionSamples, listSessions,
 * listSessionEvents, listEvents, saveSummary, getSummary.
 * Hanya untuk uji; tidak menulis ke disk.
 */

class FakeAnalysisDb {
  constructor() {
    this.sessions = new Map();
    this.samples = new Map();
    this.sessionEvents = new Map();
    this.events = new Map();
    this.summaries = new Map();
    this.calls = { getSessionSamples: 0, iterateSessionSamples: 0, saveSummary: 0, getSummary: 0 };
  }

  addSession(session, rows = [], { sessionEvents = [], events = [] } = {}) {
    const id = session.session_id || session.id;
    this.sessions.set(id, { ...session });
    this.samples.set(id, rows.slice());
    this.sessionEvents.set(id, sessionEvents.slice());
    this.events.set(id, events.slice());
    return this;
  }

  getSession(id) {
    const s = this.sessions.get(id);
    return s ? { ...s } : null;
  }

  getSessionSamples(id, { fromMs, toMs, columns } = {}) {
    this.calls.getSessionSamples++;
    let rows = this.samples.get(id) || [];
    if (Number.isFinite(fromMs)) rows = rows.filter((r) => r.t_ms >= fromMs);
    if (Number.isFinite(toMs)) rows = rows.filter((r) => r.t_ms <= toMs);
    if (Array.isArray(columns)) {
      rows = rows.map((r) => Object.fromEntries(columns.map((c) => [c, r[c] === undefined ? null : r[c]])));
    } else {
      rows = rows.map((r) => ({ ...r }));
    }
    return rows;
  }

  iterateSessionSamples(id, cb) {
    this.calls.iterateSessionSamples++;
    for (const r of this.samples.get(id) || []) cb({ ...r });
  }

  countSessionSamples(id) {
    return (this.samples.get(id) || []).length;
  }

  listSessions(query = {}) {
    const rows = [...this.sessions.values()].map((s) => ({ ...s }));
    const pageSize = query.pageSize || rows.length || 1;
    return { rows, total: rows.length, page: 1, pageSize };
  }

  listSessionEvents(sessionId) {
    return (this.sessionEvents.get(sessionId) || []).map((e) => ({ ...e }));
  }

  listEvents(query = {}) {
    if (query.sessionId) return (this.events.get(query.sessionId) || []).map((e) => ({ ...e }));
    return [...this.events.values()].flat().map((e) => ({ ...e }));
  }

  saveSummary(sessionId, version, summary) {
    this.calls.saveSummary++;
    this.summaries.set(sessionId, {
      session_id: sessionId,
      version,
      computed_at: new Date().toISOString(),
      summary_json: JSON.stringify(summary)
    });
  }

  getSummary(sessionId) {
    this.calls.getSummary++;
    const s = this.summaries.get(sessionId);
    return s ? { ...s } : null;
  }
}

module.exports = { FakeAnalysisDb };
