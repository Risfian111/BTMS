// State klien terpusat. Semua halaman membaca dari sini, tidak ada yang
// menyimpan state ganda-nya sendiri.

export const state = {
  config: null,          // snapshot.config
  link: null,             // status koneksi serial
  telemetry: null,        // sampel telemetri terakhir (bentuk penuh dari derive+protect)
  session: { active: false, lastSummary: null },
  sessions: [],           // riwayat sesi (data/sessions.json)
  events: [],             // seluruh event proteksi sejak server start
  chart: { count: 0, series: {} },
  notices: [],
  lastSummary: null,      // ringkasan sesi yang baru saja STOP
  lastRxAt: null,         // waktu sampel terakhir diterima (untuk deteksi data basi)
  socketConnected: false
};

export function applySnapshot(s) {
  state.config = s.config;
  state.link = s.link;
  state.telemetry = s.telemetry;
  // Snapshot bisa berisi sampel lama (perangkat sudah berhenti mengirim).
  // Umurnya diukur dari waktu server sampel itu, bukan waktu snapshot tiba,
  // agar halaman yang baru dibuka tidak menampilkan data lama sebagai live.
  state.lastRxAt = s.telemetry?.tServerMs ?? null;
  if (s.indexError) applyNotice({ message: s.indexError });
  state.session = s.session;
  state.lastSummary = s.session?.lastSummary ?? null;
  state.events = (s.events || []).slice().reverse(); // server: lama -> baru
  state.chart = s.chart || { count: 0, series: {} };
  // ΔT (selisih suhu antar sel) tidak dikirim server; turunkan dari tmax - tmin.
  const { tmax = [], tmin = [] } = state.chart.series || {};
  if (state.chart.series) state.chart.series.dt ??= tmax.map((p, i) => ({
    x: p.x, y: Number.isFinite(p.y) && Number.isFinite(tmin[i]?.y) ? p.y - tmin[i].y : null
  }));
  state.sessions = s.sessions || [];
}

export function applyTelemetry(d) {
  state.telemetry = d;
  state.lastRxAt = Date.now(); // waktu terima di klien, untuk deteksi data basi
  state.link = d.link ?? state.link;
  state.session = d.session ?? state.session;
  pushChartPoint(d);
}

export function applyLink(link) {
  state.link = link;
}

export function applySession(session) {
  if (session.active && state.session?.id !== session.id) {
    state.chart = { count: 0, series: {} };
    state.lastSummary = null;
    if (state.telemetry) {
      state.telemetry.energy = null;
      state.telemetry.load = null;
      Object.assign(state.telemetry.pack, { ahSession: null, whSession: null, socIndicative: null });
    }
  }
  state.session = session;
}

export function applyEvent({ action, event }) {
  const idx = state.events.findIndex((e) => e.id === event.id);
  if (idx === -1) state.events.unshift(event);
  else state.events[idx] = event;
}

export function applyNotice(notice) {
  state.notices.unshift(notice);
  state.notices = state.notices.slice(0, 20);
}

export function applySummary(summary) {
  state.lastSummary = summary;
}

export function applySessionsList(list) {
  state.sessions = list;
}

/** Menambah satu titik ke buffer chart klien mengikuti bentuk buffer.js server. */
function pushChartPoint(d) {
  const n = state.config?.cellCount || 6;
  const series = state.chart.series;
  const t = d.tServerMs;

  const push = (key, y) => {
    if (!series[key]) series[key] = [];
    series[key].push({ x: t, y });
    if (series[key].length > 1200) series[key].shift();
  };

  push("pv", d.pack.voltage);
  push("pi", d.pack.current);
  push("pw", d.pack.power);
  push("wh", d.pack.whSession);
  push("ah", d.pack.ahSession);
  push("vi", d.pack.voltageIna ?? null);
  push("vb", d.pack.cellSumBms ?? null);
  // Ketiga kanal arus: discharge positif, sama dengan buffer server.
  push("ia", d.current?.rawNormalized ?? null);
  push("ie", d.current?.compensatedNormalized ?? null);
  push("ib", d.current?.bms ?? null);
  push("soc", d.pack.socIndicative);
  push("tmin", d.temp.min);
  push("tmax", d.temp.max);
  push("tavg", d.temp.avg);
  push("dv", d.voltage.delta);
  push("dt", d.temp.delta ?? null);
  for (let i = 0; i < n; i++) {
    push(`cv${i}`, d.cells[i]?.voltage ?? null);
    push(`ct${i}`, d.cells[i]?.temperature ?? null);
    push(`tr${i}`, d.cells[i]?.temperatureRaw ?? null);
    push(`tf${i}`, d.cells[i]?.temperatureFiltered ?? null);
  }
  state.chart.count = (state.chart.count || 0) + 1;
}
