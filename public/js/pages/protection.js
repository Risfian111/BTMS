import { state } from "../store.js";
import { num, dateTime } from "../format.js";
import { acknowledgeEvent } from "../socket.js";
import { $, setText, bindSeg, systemView, paramView, PARAMS, escapeHtml } from "../ui.js";

let filter = "all";

export function initProtection() {
  $("eventTable")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-ack]");
    if (!btn) return;
    btn.disabled = true;
    acknowledgeEvent(btn.dataset.ack);
  });
  bindSeg($("eventFilter"), ({ filter: f }) => { filter = f; renderEventTable(); });

  // Kerangka kartu parameter dibuat sekali; nilainya diperbarui tiap sampel.
  $("protGrid").innerHTML = Object.entries(PARAMS).map(([key, p]) => `
    <article class="card prot-card" id="prot-${key}">
      <div class="card-head"><h3><span class="icon">${p.icon}</span>${p.name}</h3><span class="badge good">Normal</span></div>
      <div class="gauge-value"><strong>--</strong><small>${p.unit}</small></div>
      <div class="gauge-label"><span>Kedekatan ke batas</span><b class="close-pct">--</b></div>
      <div class="gauge" title="0% = jauh dari batas, 100% = tepat di batas"><i style="width:0%"></i></div>
      <div class="gauge-foot"><span class="margin">Sisa --</span><span class="limit">Batas --</span></div>
    </article>`).join("");
}

/**
 * Seberapa dekat nilai ke ambang, 0–100%. Tegangan diukur terhadap rentang
 * kerja sel (UV..OV), arus & suhu terhadap batasnya. Dengan begitu 90% tepat
 * sama dengan titik mulai WARNING (warningRatio) di protect.js.
 */
function closeness(key, info) {
  const th = state.config?.thresholds;
  if (info?.actual == null || !th) return 0;
  const span = th.cellOverVoltage - th.cellUnderVoltage;
  if (key === "ov") return ((info.actual - th.cellUnderVoltage) / span) * 100;
  if (key === "uv") return ((th.cellOverVoltage - info.actual) / span) * 100;
  return info.threshold ? (Math.abs(info.actual) / info.threshold) * 100 : 0;
}

/** "sel1" -> "Sel 1", "sensor4" -> "Sensor 4", "pack" -> "Pack". */
function prettyTarget(t) {
  return String(t).replace(/^(sel|sensor)(\d+)$/i, (_, w, n) => `${w[0].toUpperCase()}${w.slice(1)} ${n}`)
    .replace(/^pack$/i, "Pack");
}

export function renderProtection(d) {
  const params = d?.status?.parameters || {};
  const overall = d?.status?.overall;
  const view = systemView(d?.status);
  const cls = d ? view.cls : "neutral";

  const hero = $("protHero");
  if (hero) {
    hero.className = `hero-status ${cls === "trip" ? "crit" : cls}`;
    hero.querySelector(".icon").textContent = cls === "good" ? "verified_user" : cls === "warn" ? "warning"
      : cls === "neutral" ? "hourglass_empty" : "gpp_bad";
  }
  setText("protectionPageState", d ? view.label : "Menunggu data");
  if (hero) hero.title = view.title;
  setText("protectionAlarmCount", String(Object.values(params).filter((p) => p.state === "ALARM").length));
  setText("protectionTripCount", String(state.events.filter((e) => e.type === "BMS_TRIP").length));
  setText("protectionChannelCount", d ? `${d.cells.filter((c) => c.voltageValid).length}/${d.cells.length}` : "--");

  for (const [key, p] of Object.entries(PARAMS)) {
    const card = $(`prot-${key}`);
    if (!card) continue;
    const info = params[key];
    const view = paramView(info);
    const lvl = view.cls;
    const badge = card.querySelector(".badge");
    badge.className = `badge ${lvl === "trip" ? "crit" : lvl}`;
    badge.textContent = view.label;
    badge.title = view.noData ? "Tidak ada data valid; status parameter ini tidak dapat dinilai" : "";
    card.querySelector(".gauge-value strong").textContent = info?.actual == null ? "--" : num(info.actual, p.digits);
    const gauge = card.querySelector(".gauge");
    gauge.className = `gauge ${lvl === "trip" ? "crit" : lvl}`;
    const close = Math.max(0, Math.min(100, closeness(key, info)));
    gauge.querySelector("i").style.width = `${close}%`;
    card.querySelector(".close-pct").textContent = info?.actual == null ? "--" : `${num(close, 0)}%`;
    // Sisa dalam satuan aslinya: UV dihitung ke bawah, lainnya ke atas.
    const margin = info?.actual == null || info.threshold == null ? null
      : key === "uv" ? info.actual - info.threshold : info.threshold - info.actual;
    card.querySelector(".margin").textContent = margin === null ? "Sisa --"
      : margin >= 0 ? `Sisa ${num(margin, p.digits)} ${p.unit}` : `Lewat ${num(-margin, p.digits)} ${p.unit}`;
    card.querySelector(".limit").textContent = info?.threshold == null ? "Batas --"
      : `Batas ${num(info.threshold, p.digits)} ${p.unit}${info.target ? ` · ${prettyTarget(info.target)}` : ""}`;
  }

  const banner = $("tripBanner");
  if (banner) {
    const tripped = Boolean(d?.status?.bmsTripped);
    banner.hidden = !tripped;
    if (tripped) {
      const direct = d.status.tripSource === "jkbms";
      setText("tripBannerTitle", direct ? "BMS TRIP" : "BMS TRIP (PERKIRAAN)");
      banner.querySelector("span:last-child").textContent = direct
        ? "Dilaporkan langsung oleh BMS."
        : "Arus turun ke ~0 A saat sesi berjalan. Tidak dikonfirmasi BMS: periksa beban dan BMS.";
    }
  }
  renderBmsStatus(d);
  renderConfig();
  const dot = $("navAlarmDot");
  if (dot) dot.hidden = !(overall === "ALARM" || overall === "BMS_TRIP");

  renderEventTable();
}

function renderEventTable() {
  const tbody = $("eventTable");
  if (!tbody) return;
  const events = state.events.filter((e) =>
    filter === "active" ? !e.tEnd : filter === "trip" ? e.type === "BMS_TRIP" : true);
  if (!events.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty">Tidak ada event</td></tr>`;
    return;
  }
  tbody.innerHTML = events.map((ev) => `
    <tr>
      <td>${eventTypeBadge(ev)}</td>
      <td>${PARAMS[ev.parameter]?.name ?? escapeHtml(ev.parameter)}${ev.target ? ` <span class="muted">${escapeHtml(prettyTarget(ev.target))}</span>` : ""}</td>
      <td class="num">${num(ev.actual, 3)} ${escapeHtml(ev.unit || "")}</td>
      <td>${dateTime(ev.tStart)}</td>
      <td>${ev.tEnd ? dateTime(ev.tEnd) : '<span class="badge crit">Aktif</span>'}</td>
      <td>${ev.acknowledged ? '<span class="muted">Diketahui</span>' : `<button class="btn sm" data-ack="${escapeHtml(ev.id)}">Tandai</button>`}</td>
    </tr>`).join("");
}

/** Tipe event beserta sumbernya. Trip hasil inferensi diberi label "perkiraan". */
function eventTypeBadge(ev) {
  if (ev.type !== "BMS_TRIP") {
    return `<span class="badge warn" title="Ambang dashboard terlampaui (dihitung server dari data sensor)">Alarm</span>`;
  }
  if (ev.source === "jkbms") return `<span class="badge crit" title="Dilaporkan langsung oleh BMS">BMS Trip</span>`;
  return `<span class="badge crit" title="${escapeHtml(ev.note || "Disimpulkan dari arus, bukan dibaca dari BMS")}">BMS Trip · perkiraan</span>`;
}

function hex32(v) {
  return `0x${(v >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

/**
 * Status BMS apa adanya. Nilai yang tidak dikirim payload ditulis
 * "Tidak tersedia", bukan dianggap normal. alarm_bits ditampilkan mentah
 * karena pemetaan bit ke OV/UV/OC/OT belum diverifikasi.
 */
function renderBmsStatus(d) {
  const status = d?.status;
  const bms = d?.bms;
  const set = (id, value, note = "", warnNote = false) => {
    setText(id, value);
    setText(`${id}Note`, note);
    $(`${id}Note`)?.classList.toggle("invalid", warnNote);
  };
  if (!d) {
    ["bmsTripMode", "bmsTripState", "bmsCurrent", "bmsAlarmBits", "bmsSoc"].forEach((id) => set(id, "--"));
    setText("bmsSourceNote", "menunggu data");
    return;
  }
  setText("bmsSourceNote", d.source === "mqtt" ? "sumber: payload MQTT ESP32" : d.source === "simulator" ? "sumber: simulator" : "sumber: serial Arduino");

  const mode = status?.tripDetection;
  const setpoint = state.session?.metadata?.currentSetpoint;
  if (mode === "jkbms") set("bmsTripMode", "Dari BMS", "status dibaca langsung");
  else if (mode === "inferred") set("bmsTripMode", "Perkiraan", `dari arus vs setpoint${Number.isFinite(setpoint) ? ` ${num(setpoint, 1)} A` : ""}`);
  else if (mode === "unavailable") {
    const why = d.source === "mqtt" ? "payload tidak mengirim status MOSFET" : "status BMS tidak terbaca";
    const inference = state.config?.protection?.tripInferenceEnabled === false
      ? "perkiraan dari arus dinonaktifkan" : "perkiraan dari arus aktif saat sesi berjalan";
    set("bmsTripMode", "Tidak tersedia", `${why}; ${inference}`, true);
  }
  else set("bmsTripMode", "--", "versi server lama");

  if (status?.bmsTripped) set("bmsTripState", status.tripSource === "jkbms" ? "Trip" : "Trip (perkiraan)",
    status.tripSource === "jkbms" ? "dilaporkan BMS" : "tidak dikonfirmasi BMS", true);
  else if (mode === "unavailable") set("bmsTripState", "Tidak diketahui", "tidak ada sumber status trip", true);
  else set("bmsTripState", "Tidak ada trip", mode === "inferred" ? "berdasarkan arus" : "dilaporkan BMS");

  if (Number.isFinite(bms?.current)) set("bmsCurrent", `${num(bms.current, 2)} A`, "dari BMS");
  else set("bmsCurrent", "Tidak tersedia", "tidak valid atau tidak dikirim", true);

  if (bms?.alarmValid && Number.isInteger(bms.alarmBits)) set("bmsAlarmBits", hex32(bms.alarmBits), "belum dipetakan ke jenis alarm");
  else set("bmsAlarmBits", "Tidak tersedia", d.source === "mqtt" ? "alarm_valid = false atau tidak dikirim" : "tidak ada di sumber ini", true);

  if (Number.isFinite(bms?.soc)) set("bmsSoc", `${num(bms.soc, 0)} %`, "dari BMS");
  else set("bmsSoc", "Tidak tersedia", d.source === "mqtt" ? "tidak ada di payload" : "BMS tidak terbaca", true);
}

/** Konfigurasi proteksi aktif, hanya-baca (dari snapshot server). */
let configShown = null;
function renderConfig() {
  const cfg = state.config;
  const el = $("cfgStrip");
  if (!el || !cfg?.thresholds || configShown === cfg) return;
  configShown = cfg;
  const th = cfg.thresholds;
  const pr = cfg.protection;
  const item = (label, value, note = "") =>
    `<div><span>${label}</span><b>${value}</b>${note ? `<small class="muted">${note}</small>` : ""}</div>`;
  el.innerHTML = [
    item("Tegangan sel", `${num(th.cellUnderVoltage, 2)}–${num(th.cellOverVoltage, 2)} V`, "UV – OV"),
    item("Arus berlebih", `${num(th.overCurrent, 1)} A`, "OC"),
    item("Suhu tinggi", `${num(th.overTemperature, 1)} °C`, "OT"),
    item("Perhatian", `${num(th.warningRatio * 100, 0)}%`, "dari ambang / rentang kerja"),
    item("Debounce", pr ? `${pr.debounceSamples} sampel` : "--",
      pr ? `perkiraan trip ${pr.tripInferenceEnabled ? "aktif" : "nonaktif"} · deadband ${num(pr.tripCurrentDeadband, 2)} A` : "")
  ].join("");
}
