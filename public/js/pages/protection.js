import { state } from "../store.js";
import { num, dateTime } from "../format.js";
import { acknowledgeEvent } from "../socket.js";
import { $, setText, bindSeg, systemView, paramView, directionOf, PARAMS, escapeHtml } from "../ui.js";
import { eventName, eventTarget, eventType, eventValue, eventNote } from "../events.js";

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
      <div class="card-head"><h3><span class="icon">${p.icon}</span>${p.name}</h3><span class="badge neutral">Menunggu</span></div>
      <div class="gauge-value"><strong>--</strong><small>${p.unit}</small></div>
      <div class="gauge-label"><span>Kedekatan ke batas</span><b class="close-pct">--</b></div>
      <div class="gauge" title="0% = jauh dari batas, 100% = tepat di batas"><i style="width:0%"></i></div>
      <div class="gauge-foot"><span class="margin">Sisa --</span><span class="limit">Batas --</span></div>
    </article>`).join("");
}

/**
 * Seberapa dekat nilai ke ambang, 0 sampai 100%. Tegangan diukur terhadap
 * rentang kerja sel (UV..OV), arus dan suhu terhadap batasnya.
 */
function closeness(key, info) {
  const th = state.config?.thresholds;
  if (info?.actual == null || !th) return 0;
  const span = th.cellOverVoltage - th.cellUnderVoltage;
  if (key === "ov") return ((info.actual - th.cellUnderVoltage) / span) * 100;
  if (key === "uv") return ((th.cellOverVoltage - info.actual) / span) * 100;
  return info.threshold ? (Math.abs(info.actual) / info.threshold) * 100 : 0;
}

function renderParameter(key, p, info) {
  const card = $(`prot-${key}`);
  if (!card) return;
  const view = paramView(info);
  const cls = view.cls === "trip" ? "crit" : view.cls;
  const badge = card.querySelector(".badge");
  badge.className = `badge ${cls}`;
  badge.textContent = info?.uncertain ? `${view.short}, meragukan` : view.short;
  badge.title = view.partial ? "Sel tanpa sensor yang valid tidak ikut dinilai"
    : view.noData ? "Tidak ada data valid, sehingga parameter ini tidak dapat dinilai"
    : info?.uncertain ? "Sensor yang memicu pembacaan ini tidak wajar. Periksa suhu sel secara langsung." : "";
  const hasValue = info?.actual != null;
  card.querySelector(".gauge-value strong").textContent = hasValue ? num(info.actual, p.digits) : "--";
  const gauge = card.querySelector(".gauge");
  // Batang menunjukkan jarak ke batas, jadi warnanya mengikuti tingkat, bukan kelengkapan sensor.
  gauge.className = `gauge ${view.level === "trip" ? "crit" : view.level}`;
  const close = Math.max(0, Math.min(100, closeness(key, info)));
  gauge.querySelector("i").style.width = `${close}%`;
  card.querySelector(".close-pct").textContent = hasValue ? `${num(close, 0)}%` : "--";
  // Sisa dalam satuan aslinya: UV dihitung ke bawah, lainnya ke atas.
  const margin = !hasValue || info.threshold == null ? null
    : key === "uv" ? info.actual - info.threshold : info.threshold - info.actual;
  card.querySelector(".margin").textContent = margin === null ? "Sisa --"
    : margin >= 0 ? `Sisa ${num(margin, p.digits)} ${p.unit}` : `Lewat ${num(-margin, p.digits)} ${p.unit}`;
  const target = info?.target ? eventTarget(info) : "";
  card.querySelector(".limit").textContent = info?.threshold == null ? "Batas --"
    : `Batas ${num(info.threshold, p.digits)} ${p.unit}${target ? ` · ${target}` : ""}`;
}

export function renderProtection(d) {
  const status = d?.status;
  const view = systemView(status);
  const cls = d ? view.cls : "neutral";

  const hero = $("protHero");
  hero.className = `hero-status ${cls === "trip" ? "crit" : cls}`;
  hero.title = view.title;
  hero.querySelector(".icon").textContent = { good: "verified_user", warn: "warning", neutral: "hourglass_empty" }[cls] ?? "gpp_bad";
  setText("protectionPageState", d ? view.label : "Menunggu data");
  const active = (type) => state.events.filter((e) => e.type === type && !e.tEnd).length;
  setText("protectionAlarmCount", String(active("ALARM")));
  setText("protectionFaultCount", String(active("FAULT")));
  setText("protectionTripCount", String(state.events.filter((e) => e.type === "BMS_TRIP").length));
  setText("protectionChannelCount", d ? `${d.cells.filter((c) => c.voltageValid).length}/${d.cells.length}` : "--");

  for (const [key, p] of Object.entries(PARAMS)) renderParameter(key, p, status?.parameters?.[key]);

  const banner = $("tripBanner");
  banner.hidden = !status?.bmsTripped;
  if (status?.bmsTripped) {
    const direct = status.tripSource === "jkbms";
    setText("tripBannerTitle", direct ? "BMS TRIP" : "BMS TRIP (PERKIRAAN)");
    banner.querySelector("span:last-child").textContent = direct
      ? "Status pemutusan dikirim oleh JK BMS."
      : "Kedua sensor arus turun bersamaan saat beban masih diminta. Belum dikonfirmasi JK BMS. Periksa beban dan BMS.";
  }
  renderBmsStatus(d);
  renderConfig();
  const dot = $("navAlarmDot");
  if (dot) dot.hidden = !["ALARM", "BMS_TRIP"].includes(status?.overall);

  renderEventTable();
}

let shownEvents = "";
function renderEventTable() {
  const events = state.events.filter((e) => (filter === "all" ? true : filter === "active" ? !e.tEnd : e.type === filter));
  const html = events.map((e) => {
    const [label, cls] = eventType(e);
    const target = eventTarget(e);
    return `<tr>
      <td><span class="badge ${cls}">${label}</span></td>
      <td>${escapeHtml(eventName(e))}${target ? ` <span class="muted">${escapeHtml(target)}</span>` : ""}</td>
      <td class="num">${escapeHtml(eventValue(e))}</td>
      <td>${dateTime(e.tStart)}</td>
      <td>${e.tEnd ? dateTime(e.tEnd) : '<span class="badge crit">Aktif</span>'}</td>
      <td class="wrap">${escapeHtml(eventNote(e) || "—")}</td>
      <td>${e.acknowledged ? '<span class="muted">Diketahui</span>' : `<button class="btn sm" data-ack="${escapeHtml(e.id)}">Tandai</button>`}</td>
    </tr>`;
  }).join("") || '<tr><td colspan="7" class="empty">Tidak ada kejadian</td></tr>';
  if (html === shownEvents) return;
  shownEvents = html;
  $("eventTable").innerHTML = html;
}

/** Nama alarm menurut konfigurasi. Bit yang tidak dipetakan ditulis nomornya. */
function alarmNames(bits) {
  const names = state.config?.alarms?.bmsAlarmBits ?? {};
  const list = [];
  for (let k = 0; k < 32; k++) if ((bits >>> k) & 1) list.push(names[k] ?? `bit ${k}`);
  return list.join(", ");
}

/** Status BMS apa adanya. Nilai yang tidak dikirim ditulis tidak tersedia, bukan dianggap normal. */
function renderBmsStatus(d) {
  const set = (id, value, note = "", warn = false) => {
    setText(id, value);
    setText(`${id}Note`, note);
    $(`${id}Note`)?.classList.toggle("invalid", warn);
  };
  if (!d) {
    ["bmsTripMode", "bmsTripState", "bmsCurrent", "bmsAlarmBits", "bmsSoc"].forEach((id) => set(id, "--"));
    setText("bmsSourceNote", "menunggu data");
    return;
  }
  const { status, bms, current } = d;
  setText("bmsSourceNote", { mqtt: "dari JK BMS lewat Mega dan ESP32-S3", simulator: "dari simulator" }[d.source] ?? "dari serial Arduino");

  const mode = status?.tripDetection;
  if (mode === "jkbms") set("bmsTripMode", "Dari JK BMS", "status dikirim perangkat");
  else if (mode === "inferred") set("bmsTripMode", "Perkiraan", "dari dua sensor arus, selama beban diminta");
  else set("bmsTripMode", "Tidak tersedia", !state.config?.protection?.tripInferenceEnabled ? "perkiraan dinonaktifkan"
    : "perangkat tidak mengirim status MOSFET. Perkiraan aktif setelah beban ditandai diminta pada sesi.", true);

  if (status?.bmsTripped) set("bmsTripState", status.tripSource === "jkbms" ? "Trip" : "Trip, perkiraan",
    status.tripSource === "jkbms" ? "dari JK BMS" : "belum dikonfirmasi JK BMS", true);
  else if (mode === "jkbms" || mode === "inferred") set("bmsTripState", "Tidak ada trip", mode === "inferred" ? "menurut kedua sensor arus" : "dari JK BMS");
  else set("bmsTripState", "Tidak diketahui", "tidak ada sumber status trip", true);

  if (Number.isFinite(current?.bms)) set("bmsCurrent", `${num(Math.abs(current.bms), 2)} A`,
    `${directionOf(current.bms, state.config?.integration?.deadbandA)}, nilai asli ${num(current.signedBms, 2)} A`);
  else set("bmsCurrent", "Tidak tersedia", "tidak valid atau tidak dikirim", true);

  if (!bms?.alarmValid) set("bmsAlarmBits", "Tidak tersedia", "tidak valid atau tidak dikirim", true);
  else if (!bms.alarmBits) set("bmsAlarmBits", "Tidak ada", "kode 0x00000000");
  else set("bmsAlarmBits", `0x${(bms.alarmBits >>> 0).toString(16).toUpperCase().padStart(8, "0")}`, alarmNames(bms.alarmBits), true);

  if (Number.isFinite(bms?.soc)) set("bmsSoc", `${num(bms.soc, 0)} %`, "dari JK BMS");
  else set("bmsSoc", "Tidak tersedia", "tidak dikirim perangkat", true);
}

/** Ambang yang dipakai server, hanya-baca. */
let configShown = null;
function renderConfig() {
  const cfg = state.config;
  if (!cfg?.thresholds || configShown === cfg) return;
  configShown = cfg;
  const { thresholds: th, warning: w = {}, protection: pr, temperature, alarms } = cfg;
  const item = (label, value, note) => `<div><span>${label}</span><b>${value}</b><small class="muted">${note}</small></div>`;
  $("cfgStrip").innerHTML = [
    item("Tegangan sel", `${num(th.cellUnderVoltage, 2)}–${num(th.cellOverVoltage, 2)} V`, `perhatian ${num(w.uv, 3)} dan ${num(w.ov, 3)} V`),
    item("Arus", `${num(th.overCurrent, 1)} A`, `perhatian ${num(w.oc, 1)} A`),
    item("Suhu", `${num(th.overTemperature, 1)} °C`, `perhatian ${num(w.ot, 1)} °C, tanpa tunda`),
    item("Selisih sel saat istirahat", `${num(alarms.levels.cellImbalance.alarm * 1000, 0)} mV`, `perhatian ${num(alarms.levels.cellImbalance.warning * 1000, 0)} mV`),
    item("Penyaringan", `${pr.debounceSamples} sampel`, `NTC dikunci setelah ${temperature.fault.badSamples} dari ${temperature.fault.windowSamples} pembacaan buruk`)
  ].join("");
}
