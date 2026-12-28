import { state } from "./store.js";
import { initSocket } from "./socket.js";
import { initOverview, renderOverview } from "./pages/overview.js";
import { initCells, renderCells, focusOnCell } from "./pages/cells.js";
import { initPower, renderPower } from "./pages/power.js";
import { initProtection, renderProtection } from "./pages/protection.js";
import { initSession, renderSession } from "./pages/session.js";
import { initDatabase, showDatabase } from "./pages/database.js";
import { initThermal, renderThermal } from "./pages/thermal.js";
import { initAnalysis, showAnalysis } from "./pages/analysis.js";
import { initAlerts, checkAlerts } from "./alerts.js";
import { restyleCharts } from "./charts/factory.js";
import { $, setText, systemView } from "./ui.js";
import { renderFreshness } from "./freshness.js";
import { renderSensorBanner, renderDiagnostics } from "./diagnostics.js";

const TITLES = { overview: "Ringkasan", cells: "Sel Baterai", thermal: "Termal", power: "Daya & Energi", protection: "Proteksi", session: "Sesi Uji", analysis: "Analisis", database: "Database" };

// ---------- Navigasi (pakai hash supaya tombol back & refresh tetap di halaman yang sama) ----------
let shownPage = null;
function showPage(page) {
  if (!TITLES[page]) page = "overview";
  // Halaman baru dibaca dari atas; muat ulang mempertahankan posisi gulir.
  if (shownPage && shownPage !== page) window.scrollTo(0, 0);
  shownPage = page;
  document.querySelectorAll(".nav a").forEach((a) => a.classList.toggle("active", a.dataset.page === page));
  document.querySelectorAll(".page").forEach((p) => p.classList.toggle("active", p.id === `page-${page}`));
  setText("pageTitle", TITLES[page]);
  document.title = `${TITLES[page]} · BTMS`;
  if (page === "database") showDatabase();
  if (page === "analysis") showAnalysis();
  requestAnimationFrame(() => {
    document.querySelectorAll(`#page-${page} canvas`).forEach((c) => window.Chart?.getChart(c)?.resize());
  });
}
window.addEventListener("hashchange", () => showPage(location.hash.slice(1)));

// Klik kartu sel di Ringkasan -> buka halaman Sel dan sorot sel tsb.
$("cellCards").addEventListener("click", (e) => {
  const card = e.target.closest("[data-cell]");
  if (!card) return;
  location.hash = "cells";
  focusOnCell(Number(card.dataset.cell));
});

// ---------- Tema ----------
function applyThemeIcon() {
  $("themeToggle").querySelector(".icon").textContent = document.documentElement.dataset.theme === "dark" ? "light_mode" : "dark_mode";
}
$("themeToggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("theme", next);
  applyThemeIcon();
  restyleCharts();
});
applyThemeIcon();

// ---------- Notifikasi ----------
let dismissedNotice = null;
$("noticeBar").querySelector("button").addEventListener("click", () => {
  dismissedNotice = state.notices[0];
  $("noticeBar").hidden = true;
});
function renderNotice() {
  const latest = state.notices[0];
  const bar = $("noticeBar");
  bar.hidden = !latest || latest === dismissedNotice;
  if (latest) bar.querySelector("span:nth-child(2)").textContent = latest.message;
}

// ---------- Status atas ----------
function renderTopbar(d) {
  const f = renderFreshness();

  const view = systemView(d?.status);
  let cls = view.cls;
  let label = view.label;
  // Status dari data basi tidak boleh tampak hijau.
  if (d && f.kind !== "live") {
    if (cls === "good") cls = "neutral";
    label = `${label} · tidak terkini`;
  }
  const sb = $("systemBadge");
  sb.className = `pill ${cls}`;
  sb.title = view.title;
  sb.querySelector(".icon").textContent = cls === "good" ? "verified_user" : cls === "neutral" ? "hourglass_empty" : "warning";
  sb.querySelector("span:last-child").textContent = d ? label : "Menunggu";

  const b = state.config?.battery;
  if (b) {
    setText("packDescriptor", `${b.chemistry} · ${b.configuration}`);
    setText("packCapacity", `${b.effectiveCapacityAh} Ah efektif · ${b.nominalCapacityAh} Ah nominal`);
  }
}

// ---------- Render ----------
let chartsReady = false;
function ensureCharts() {
  // Chart butuh config (jumlah sel) sebelum dataset per sel dibuat,
  // jadi ditunda sampai snapshot pertama datang.
  if (chartsReady || !state.config) return;
  initOverview();
  initCells();
  initThermal();
  initPower();
  chartsReady = true;
  // Halaman Analisis butuh testPlan dari config; muat ulang bila sedang dibuka.
  if (location.hash === "#analysis") showAnalysis();
}

/** Bagian yang bergantung pada umur data, diperbarui juga saat tidak ada sampel masuk. */
function renderStatus(telemetry) {
  renderTopbar(telemetry);
  renderSensorBanner(telemetry);
  renderDiagnostics(telemetry);
}

function render(d) {
  ensureCharts();
  const telemetry = d || state.telemetry;
  renderStatus(telemetry);
  renderOverview(telemetry);
  renderCells(telemetry);
  renderThermal(telemetry);
  renderPower(telemetry);
  renderProtection(telemetry);
  renderSession();
  renderNotice();
  checkAlerts(telemetry);
}

initProtection();
initSession();
initDatabase();
initAnalysis();
initAlerts();
initSocket(render);
setInterval(() => renderStatus(state.telemetry), 1000);
showPage(location.hash.slice(1));
render();
