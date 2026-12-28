// Unduhan ekspor dari server (XLSX/CSV). Berkas baru diserahkan ke browser
// setelah server selesai membuatnya; bila gagal atau kosong, pesan yang
// jelas ditampilkan dan tidak ada unduhan maupun notifikasi sukses.

import { toast } from "./ui.js";
import { count } from "./format.js";

function fileNameFrom(res, fallback) {
  const cd = res.headers.get("Content-Disposition") || "";
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  if (star) { try { return decodeURIComponent(star[1]); } catch { /* pakai bentuk biasa */ } }
  const plain = /filename="?([^";]+)"?/i.exec(cd);
  return plain ? plain[1] : fallback;
}

async function errorMessage(res) {
  try {
    const body = await res.json();
    return body.error || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/**
 * Meminta ekspor ke `url`, menonaktifkan `button` selama proses.
 * Mengembalikan { ok, rows } atau { ok: false, empty, error }.
 */
export async function downloadExport(url, button, { fallbackName = "ekspor", label = "Ekspor" } = {}) {
  if (button?.disabled) return { ok: false };
  const original = button?.innerHTML;
  const started = Date.now();
  let timer = null;
  if (button) {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = "Menyiapkan…";
    // Ekspor besar bisa makan waktu; tampilkan bahwa proses masih berjalan.
    timer = setInterval(() => { button.textContent = `Menyiapkan… ${Math.round((Date.now() - started) / 1000)} dtk`; }, 1000);
  }
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const error = await errorMessage(res);
      const empty = res.status === 404 && /tidak ada sampel/i.test(error);
      toast(empty ? error : `${label} gagal: ${error}`);
      return { ok: false, empty, error };
    }
    const blob = await res.blob();
    if (!blob.size) throw new Error("berkas kosong dari server");
    const name = fileNameFrom(res, fallbackName);
    const href = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = href;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
    const rows = Number(res.headers.get("X-Export-Rows"));
    toast(Number.isFinite(rows) && res.headers.has("X-Export-Rows")
      ? `${label}: ${count(rows)} baris · ${name}`
      : `${label}: ${name}`);
    return { ok: true, rows };
  } catch (err) {
    // Termasuk koneksi terputus di tengah streaming (berkas tidak lengkap).
    toast(`${label} gagal: ${err.message}`);
    return { ok: false, error: err.message };
  } finally {
    clearInterval(timer);
    if (button) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.innerHTML = original;
    }
  }
}
