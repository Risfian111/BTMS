# Fixture uji (data nyata, hanya-baca)

Semua fixture diambil dari data pengujian/DB lama milik proyek ini (snapshot
read-only DB live 2026-12-23 dan CSV `data/logs` lama). **Jangan diubah**:
uji regresi bergantung pada nilai persisnya. Simulasi lama (S01/S02) tetap
bertanda simulasi.

## `legacy/` — CSV & metadata format V1

| File | Isi | Nilai acuan (forensik) |
|---|---|---|
| `S05_0.8C_19mm_ASE_R1_20261220_2005.csv.gz` | CSV S05 lengkap (25 baris `#` meta, header 46 kolom, 2.430 baris data) | Baris pertama 2026-12-20T13:05:40.561Z (elapsed 0,6 s, seq 77); terakhir 13:57:24.981Z (elapsed 3105,0 s, seq 105); 12 wrap uint8; 671 seq hilang (throttle CSV); tanpa duplikat. Trapezoid (gap maks 10 s; 77 interval > 2 s, tidak ada > 10 s): INA −7,4917 Ah / −126,595 Wh (V_INA×I_INA); BMS −11,8026 Ah / −199,434 Wh (V_INA×I_BMS). Median INA −8,737 A, BMS −13,805 A, rasio BMS/INA 1,5765 (p10 1,5709, p90 1,5802). |
| `S05_head160.csv` | Meta + header + 160 baris pertama S05 | Diam (+0,6..+2,6 s, I=0) → beban N≈2 (+3,6 s INA, BMS menyusul +4,7 s) → N≈4 (+19..+36 s) → N≈6 (≥ +43,7 s). Trip inferensi lama di +2,6 s = PALSU (bit alarm JK valid = 0). |
| `S04_0.6C_20mm_ASE_R1_20261219_1445.csv` | 89 baris | temp_C4 kosong semua, temp_C1 kosong 16 baris; status BMS_TRIP/ALARM/WARNING; ekor senyap 88 s sebelum stop. INA −0,1593 Ah / −2,7735 Wh, BMS −0,2500 Ah / −4,3550 Wh. Pelepasan beban bertahap 8,96 → 6,29 → 0 A di +86,9..+93,9 s = BUKAN trip. |
| `S03_0.4C_16mm_MET_R1_20261219_1222.csv` | 15 baris, tanpa beban | temp_C1 melompat (−12,80, 1,31, 31,77, 72,00 …). Ah = 0 benar (tidak ada beban), sesi = "tanpa beban terdeteksi". |
| `S01_…csv`, `S02_…csv` | Artefak uji integrasi V1 (header `simulated : YES`) | Format serial 6×INA lama; −0,04644 Ah / −0,9356 Wh. Harus diimpor sebagai SIMULASI, tidak boleh masuk DB eksperimen. |
| `*_events.csv` | Event V1 per sesi | S05: event OT terbuka (T1 macet), trip inferensi palsu. |
| `sessions.json` | Indeks sesi V1 (S01–S05) | ID tertinggi = S05. |
| `db_test_sessions.json`, `db_protection_events_sessions.json` | Baris `test_sessions` & event bersesi dari DB lama | Ah/Wh 0 palsu untuk S03–S05. |

## `raw/` — payload MQTT asli (`raw_frames`), JSON Lines gzip

Setiap baris: `{ sample_id, ts_ms /*waktu terima server*/, session_id, device_id, payload /*string JSON ESP32*/ }`.

| File | Baris | Catatan |
|---|---|---|
| `s05_raw_frames.jsonl.gz` | 3.101 | Seluruh sampel S05 di DB (lebih lengkap dari CSV). Trapezoid: INA −7,4922 Ah / −126,602 Wh; BMS −11,8046 Ah / −199,465 Wh (V_INA×I_BMS) — sama dengan memakai ts_ms atau uptime_ms; CSV vs DB selisih < 0,05 %. |
| `s05_window_padded.jsonl.gz` | 3.231 | Jendela 13:04:48–13:58:12Z (pra-uji 10 s + 42 s pelepasan beban setelah stop). INA −7,5543 Ah, BMS −11,9062 Ah. |
| `s04_raw_frames.jsonl.gz` | 115 | S04 (reboot ESP32 di akhir, V_INA terakhir 2,48 V → dulu diganti jumlah sel). |
| `s06_raw_frames.jsonl.gz` | 1.242 | S06 lengkap, 2026-12-25 17:20:18–17:41:00 WIB, disalin dari snapshot DB 2026-12-25. CSV lama hanya memuat 986 baris karena throttle. INA226 negatif saat discharge. JK BMS belum terbaca ±34 s pertama, beban terpasang ±1 menit setelah mulai. Trapezoid memakai uptime: INA mentah 1,9436 Ah, INA226 EST 3,0671 Ah, JK 3,0717 Ah. TT01 mengambang (−21…73 °C) dan TT04 ≈ −6 °C sepanjang sesi. |
| `anomalies.jsonl.gz` | 18 | Sel 0 V setelah boot (sebagian bertanda valid): 217494, 217664–217672, 220004–220006; substitusi tegangan pack (INA 0,774 V / 2,48 V): 217673, 218137; T4 ≈ −31 °C bertanda valid (NTC terbuka): 218040–218042. Harapan: nilai implausibel → `null` + warning. |
| `v2era_20261101_sample.jsonl.gz` | 500 | Firmware era V2 (2026-11-01): 4–5 snapshot parsial per seq, discharge POSITIF, arus BMS invalid. Harapan: diciutkan ke snapshot terakhir per seq; tanda hanya dikoreksi bila `signCorrection` eksplisit. |
