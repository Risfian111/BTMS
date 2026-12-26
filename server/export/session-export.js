'use strict';

/** Ekspor penelitian per sesi dari salinan CSV dalam memori. Berkas sumber hanya dibaca. */

const fs = require('fs');
const { createHash } = require('node:crypto');
const { withCharts } = require('./charts');
const { research, channels } = require('../analysis/research');
const path = require('path');
const { parseCsv, isNumericText } = require('./csv-format');
const { createWorkbook, writeTable, writeSummarySheet, localDate, tzLabel, safeFileName } = require('./xlsx');

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

class ExportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function typed(value) {
  if (value === '' || value == null) return null;
  return isNumericText(value) ? Number(value) : value;
}

/** Memisahkan metadata '#', header, dan baris data dari CSV kanonis. */
function splitCanonicalCsv(text) {
  const records = parseCsv(text);
  const comments = [];
  let header = null;
  const rows = [];
  for (const r of records) {
    if (r.length === 1 && r[0].startsWith('#')) { if (!header) comments.push(r[0]); continue; }
    if (r.length === 1 && r[0] === '') continue;
    if (!header) { header = r; continue; }
    rows.push(r);
  }
  return { comments, header: header || [], rows };
}

/**
 * Kolom waktu ISO (timestamp, t_start, ...) dipertahankan apa adanya sebagai
 * teks, ditambah kolom "<nama>_lokal" bertipe tanggal tepat sebelumnya.
 */
function toTable({ header, rows }) {
  const isTime = header.map((h, c) => rows.some((r) => ISO_TIME.test(r[c] || '')) &&
    rows.every((r) => !r[c] || ISO_TIME.test(r[c])));
  const headers = [];
  header.forEach((h, c) => { if (isTime[c]) headers.push(`${h}_lokal`); headers.push(h); });
  const values = rows.map((r) => {
    const out = [];
    for (let c = 0; c < header.length; c++) {
      const raw = r[c] ?? '';
      if (isTime[c]) out.push(raw ? localDate(Date.parse(raw)) : null);
      const text = /^(device_id|firmware_version|calibration_version|raw_mqtt_json|note|id)$/.test(header[c]);
      out.push(isTime[c] || text ? (raw || null) : typed(raw));
    }
    // Field melebihi jumlah header (tidak seharusnya terjadi) tetap disertakan.
    for (let c = header.length; c < r.length; c++) out.push(typed(r[c]));
    return out;
  });
  const extra = rows.reduce((n,r) => Math.max(n,r.length-header.length),0);
  for (let i = 0; i < extra; i++) headers.push(`kolom_tambahan_${i + 1}`);
  return { headers, values };
}

/** '# key : value' -> [key, value]; baris lain -> ['', teks]. */
function metadataRows(comments) {
  return comments
    .map((line) => line.replace(/^#\s?/, ''))
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const m = /^([A-Za-z_][\w]*)\s*:\s?(.*)$/.exec(line.trim());
      return m ? [m[1], typed(m[2].trim())] : ['', line.trim()];
    });
}

function flatten(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else if (Array.isArray(v)) out.push([key, v.length ? JSON.stringify(v) : '[]']);
    else out.push([key, v]);
  }
  return out;
}

function readIfExists(dir, name) {
  if (!name) return null;
  const file = path.join(dir, path.basename(name));
  if (!file.startsWith(dir) || !fs.existsSync(file)) return null;
  return { name: path.basename(name), text: fs.readFileSync(file, 'utf8') };
}

/**
 * Menyiapkan semua isi workbook sebelum respons dimulai, sehingga kesalahan
 * (sesi/berkas tidak ada) masih bisa dijawab dengan status HTTP yang jelas.
 */
function prepareSessionExport({ config, sessions, database }, sessionId) {
  const session = sessions.listSessions().find((s) => s.id === sessionId);
  if (!session) throw new ExportError(404, `Sesi ${sessionId} tidak ditemukan`);
  const dirs = {
    data: path.resolve(process.cwd(), config.logging.logDir),
    events: path.resolve(process.cwd(), config.logging.eventDir),
    validation: path.resolve(process.cwd(), config.logging.validationDir)
  };
  const data = readIfExists(dirs.data, session.files?.data);
  if (!data) throw new ExportError(404, `Berkas data sesi ${sessionId} tidak ditemukan`);
  const events = readIfExists(dirs.events, session.files?.events);
  const validation = readIfExists(dirs.validation, session.files?.validation);

  let summary = null;
  try { summary = database?.getSession(sessionId)?.summary ?? null; } catch { summary = null; }

  const dataCsv = splitCanonicalCsv(data.text);
  if (!dataCsv.header.length) throw new ExportError(422, `Berkas data sesi ${sessionId} tidak memiliki header kolom`);
  return {
    session, config, summary,
    sourceSha256:createHash('sha256').update(data.text).digest('hex'),
    data: { name: data.name, comments: dataCsv.comments, ...toTable(dataCsv) },
    events: events ? { name: events.name, ...toTable(splitCanonicalCsv(events.text)) } : null,
    validation: validation ? { name: validation.name, ...toTable(splitCanonicalCsv(validation.text)) } : null,
    fileName: `${safeFileName(path.basename(data.name, '.csv'))}.xlsx`
  };
}

function summarySections(p) {
  const s = p.session;
  const m = s.metadata || {};
  const ms = (iso) => (iso ? localDate(Date.parse(iso)) : null);
  const identity = [
    ['ID sesi', s.id],
    ['Mode', s.simulated ? 'SIMULASI (bukan data pengujian)' : s.simulated === false ? 'Hardware' : 'UNKNOWN'],
    ['Status pengolahan', p.processingStatus], ['SHA-256 sumber', p.sourceSha256],
    [`Mulai (${tzLabel()})`, ms(s.startedAt)],
    [`Selesai (${tzLabel()})`, ms(s.stoppedAt)],
    ['Durasi (jam:mnt:dtk)', Number.isFinite(s.durationSec) ? s.durationSec / 86400 : null, '[h]:mm:ss'],
    ['Jumlah sampel (baris Data)', p.data.values.length, '0'],
    ['ID eksperimen', m.experimentId],
    ['Beban', m.loadType], ['Jumlah resistor', m.wirewoundCount],
    ['R nominal per resistor (Ω)', m.resistorNominalOhm], ['R total (Ω)', m.equivalentOhm],
    ['Kapasitas efektif (Ah)', m.effectiveCapacityAh], ['Kapasitas nameplate (Ah)',m.nominalCapacityAh],
    ['C-rate rencana lama', m.cRate],
    ['Setpoint arus (A)', m.currentSetpoint, '0.0'],
    ['Jarak sel (mm)', m.cellSpacingMm],
    ['Fluida kerja', m.workingFluid],
    ['Ulangan', m.repetition],
    ['Target durasi (menit)', m.targetDurationMin],
    ['Operator', m.operator || null],
    ['Catatan', m.notes || null]
  ];
  const result = p.summary
    ? flatten(p.summary).filter(([k]) => !/^(events|validations|files|metadata|sessionId|simulated|startedAt|stoppedAt)(\.|$)/.test(k))
    : [['Muatan (Ah)', s.ah ?? null], ['Jumlah event', s.eventCount ?? null],
       ['Keterangan', 'Ringkasan lengkap tidak tersimpan di database untuk sesi ini; hanya nilai di data/sessions.json.']];
  const contents = [
    ['Data', `${p.data.values.length} baris × ${p.data.headers.length} kolom (berkas ${p.data.name})`],
    ['Event', p.events ? `${p.events.values.length} baris (berkas ${p.events.name})` : 'Tidak ada berkas event untuk sesi ini'],
    ['Validasi', p.validation ? `${p.validation.values.length} baris (berkas ${p.validation.name})` : 'Tidak ada berkas validasi untuk sesi ini']
  ];
  const notes = [
    ['Waktu', `Kolom *_lokal ditampilkan dalam ${tzLabel()} (Asia/Jakarta). Kolom timestamp/t_start/t_end berisi nilai UTC asli dari berkas CSV.`],
    ['Warna header', 'Biru = nilai numerik · Hijau = waktu · Abu-abu = teks/status'],
    ['SoC', 'soc_pct adalah estimasi dari muatan sesi, bukan SoC BMS.']
  ];
  return [
    { heading: 'Identitas sesi', rows: identity },
    { heading: p.summary ? 'Ringkasan hasil (dari database)' : 'Ringkasan hasil', rows: result },
    { heading: 'Metadata berkas CSV', rows: metadataRows(p.data.comments) },
    { heading: 'Isi workbook', rows: contents },
    { heading: 'Keterangan ekspor', rows: notes }
  ];
}

const SHEETS = ['01_Ringkasan','02_Metadata','03_Raw_Data','04_Processed_Data','05_Tegangan_Sel',
  '06_Temperatur_Sel','07_Arus_INA226_BMS','08_Daya_Energi','09_Analisis_Discharge','10_Validasi_Sensor',
  '11_Alarm_Proteksi','12_Kualitas_Data','13_Grafik','14_Keterangan'];

function records(table) {
  return table?.values.map(values => Object.fromEntries(table.headers.map((key,k) => [key, values[k]]))) || [];
}

function formula(expression, value) {
  return Number.isFinite(value) ? { formula:expression, result:value } : null;
}

async function writeSessionWorkbook(stream, prepared) {
  const { session, config, data, events, validation } = prepared;
  const wb = createWorkbook();
  const input = prepared.processed || records(data);
  const { samples, results, legacy } = research(input, config, records(validation));
  const count = samples.length;
  const status = prepared.processingStatus || (legacy ? 'LEGACY_UNVERIFIED' : 'PROCESSED');
  const charts = [];
  const addChart = (name, unit, sheet, series) => charts.push({ name, unit, sheet:SHEETS[sheet-1], series });
  const table = (id, headers, rows, highlight) => writeTable(wb, SHEETS[id-1], headers, rows,
    { sampleRows:Array.isArray(rows) ? rows.slice(0,50) : [], highlight });
  const dataSheet = (id, headers, highlight, adjust) => {
    function* rows() {
      for (const [k, sample] of samples.entries()) {
        const row = headers.map(key => sample[key] ?? null);
        if (adjust) adjust(row,k+2);
        yield row;
      }
    }
    return table(id,headers,rows(),highlight);
  };
  const original = (id, t, emptyHeaders) => table(id, t?.headers || emptyHeaders, t?.values || []);
  writeSummarySheet(wb, SHEETS[0], {
    title:'Ringkasan Sesi '+session.id+' · '+status,
    subtitle:data.comments[0]?.replace(/^#\s?/, '') || null,
    sections:summarySections({ ...prepared, processingStatus:status })
  });
  await table(2,['Parameter','Nilai'],[
    ['status',status], ['berkas_asli',data.name], ['sha256',prepared.sourceSha256],
    ...flatten(session.metadata,'sesi'), ...flatten(prepared.processing,'pengolahan'),
    ...metadataRows(data.comments).map(([k,v]) => ['csv_asli.'+k,v])
  ]);
  await original(3,data);
  await dataSheet(4,['elapsed_s','timestamp','timestamp_wib','measurement_timestamp','seq','device_id',
    'device_uptime_ms','source','firmware_version','processing_version','phase','pack_voltage_ina_v',
    'pack_voltage_bms_v','delta_pack_voltage_v','voltage_source','current_A','current_method','current_direction',
    'c_rate_actual','wirewound_count','resistance_ohm','load_voltage_v','load_voltage_basis','theoretical_current_a',
    'theoretical_power_w','theoretical_c_rate','per_resistor_w','rating_pct','estimated_duration_min','load_status',
    'load_warnings','soc_pct','measurement_quality'],['measurement_quality']);
  addChart('Tegangan pack','V',4,[['L','INA226'],['M','JK BMS']]);
  addChart('C-rate aktual','C',4,[['S','Aktual']]);
  const six = label => Array.from({length:6},(_,k) => ['BCDEFG'[k], label+'0'+(k+1)]);
  await dataSheet(5,['elapsed_s',...channels('cell_V'),'delta_cell_mv','cell_min_v','cell_min_index','cell_max_v',
    'cell_max_index','cell_avg_v','cell_std_v',...channels('change_v'),...channels('sag_v'),...channels('recovery_v')]);
  addChart('Tegangan enam sel','V',5,six('VT'));
  addChart('Ketidakseimbangan sel','mV',5,[['H','ΔV']]);
  await dataSheet(6,['elapsed_s',...channels('temp_C'),'temp_delta_c','temp_avg','temp_max','temp_min','alarm_max_c',
    ...channels('temp_raw_c'),...channels('temp_filtered_c'),...channels('temp_rise_c'),...channels('ntc_adc'),
    ...channels('temp_status'),...channels('temp_reasons')]);
  addChart('Temperatur enam sel tervalidasi','°C',6,six('TT'));
  addChart('Rentang temperatur','°C',6,[['H','ΔT']]);
  const minI = prepared.processing?.comparisonMinCurrentA ?? session.metadata?.comparisonMinCurrentA ??
    config.current.comparisonMinCurrentA;
  await dataSheet(7,['elapsed_s','ina_raw_normalized_a','ina_est_normalized_a','bms_current_normalized_a',
    'difference_a','deviation_pct','ina_current_raw_signed_a','ina_current_compensated_signed_a','bms_current_raw_signed_a',
    'shunt_voltage_mv','calibration_mode','calibration_version','calibration_source','calibration_gain',
    'calibration_offset_a','calibration_verified','calibration_status','ina_current_normalized_a'],[],(row,k) => {
    if (!Number.isFinite(row[2]) || !Number.isFinite(row[3])) return;
    row[4] = formula(`IF(COUNT(C${k}:D${k})=2,ABS(ABS(C${k})-ABS(D${k})),"")`,row[4]);
    row[5] = formula(`IF(AND(ISNUMBER(E${k}),ABS(D${k})>=${Number(minI)},D${k}<>0),100*E${k}/ABS(D${k}),"")`,row[5]);
  });
  addChart('Arus ternormalisasi','A',7,[['B','INA226 mentah'],['C','INA226 EST'],['D','JK BMS']]);
  addChart('Selisih magnitudo arus','A',7,[['E','|ΔI|']]);
  addChart('Deviasi relatif terhadap JK BMS','%',7,[['F','Deviasi']]);
  await dataSheet(8,['elapsed_s','discharge_power_w','ah_discharge','wh_discharge','power_W',
    'ina_power_raw_w','ina_power_compensated_w','bms_power_est_w','ah_raw','ah_compensated','ah_bms','ah_charge',
    'ah_net','wh_raw','wh_compensated','wh_bms','wh_charge','wh_net','integrated_s','missing_s','missing_voltage_s',
    'coverage_pct','complete'],[],(row,k) => {
    row[1] = formula(`IF(ISNUMBER(E${k}),MAX(0,E${k}),"")`,row[1]);
  });
  addChart('Daya discharge','W',8,[['B','Daya']]);
  addChart('Kapasitas discharge kumulatif','Ah',8,[['C','Kapasitas']]);
  addChart('Energi discharge kumulatif','Wh',8,[['D','Energi']]);
  const statHeaders = ['phase','metric','comparator','count','valid','invalid','missing_pct','mean','median','min',
    'max','stdev','range','ci95_low','ci95_high','pairs','mae','rmse','bias','mape_pct','mape_count',
    'r2','slope','intercept'];
  await table(9,statHeaders,results.map(r => statHeaders.map(key => r[key])));
  await original(10,validation,['timestamp','v_ina226','v_reference','v_error_pct','i_ina226','i_reference','i_error_pct','note']);
  await original(11,events,['id','t_start','t_end','type','source','parameter','target','actual','unit','threshold',
    'current_flowing','acknowledged','note']);
  const flags = ['valid_ina_current','valid_compensated_current','valid_bms_current','valid_pack_voltage','valid_shunt_voltage'];
  await dataSheet(12,['elapsed_s','alarm_active','sensor_fault','measurement_quality',...flags,'valid_temperature_mask',
    'valid_cell_voltage_mask','warnings','alarm_bits','alarm_valid','protection_state','bms_trip','trip_source','communication',
    'can_connected','can_current_out_of_range','seq_gap','lost_frames','duplicates','invalid_frames','gap_count','rejected_samples'],
  ['alarm_active','sensor_fault','measurement_quality',...flags]);
  addChart('Alarm dan gangguan sensor','Aktif = 1',12,[['B','Alarm / trip'],['C','Gangguan sensor']]);
  const graph = wb.addWorksheet(SHEETS[12], {views:[{state:'frozen',ySplit:2}]});
  const heading = graph.addRow(['Sesi '+session.id+' · '+status+' · waktu sejak awal sesi (s)']);
  heading.getCell(1).font = {bold:true,size:14,color:{argb:'FF1463AA'}};
  heading.height = 24;
  heading.commit();
  graph.addRow([legacy ? 'Data lama memerlukan pengolahan ulang dengan polaritas eksplisit.' :
    !count ? 'Tidak ada sampel.' : 'Grafik XY. Kanal yang tidak tersedia tidak menghasilkan titik.']).commit();
  graph.commit();
  await table(14,['Topik','Metode dan batas interpretasi'],[
    ['Status',status], ['Waktu','timestamp UTC dan timestamp_wib Asia/Jakarta. Sumbu X memakai elapsed_s.'],
    ['Data sumber','03 memuat baris CSV asli dan waktu lokal tambahan. raw_mqtt_json memuat teks akuisisi jika tersedia.'],
    ['Nilai kosong','Pengukuran hilang atau tidak sah. Angka nol menandakan nilai yang tercatat.'],
    ['Kualitas','Lihat 12 dan temp_reasons1–6 pada 06. Mask bit 0–5 berturut-turut mewakili sensor 1–6.'],
    ['Polaritas','Pada kanal normalisasi, discharge positif dan charge negatif. Tanda asli tersedia di 03 dan 07.'],
    ['R100','INA226 EST = (I_raw − offset) × gain jika model diterapkan. Periksa sumber dan versi per baris.'],
    ['Perbandingan','JK BMS adalah pembanding. ΔI = ||I_EST| − |I_JK||. Deviasi = 100 ΔI / |I_JK| bila |I_JK| ≥ '+minI+' A.'],
    ['Daya','P = V INA × I terpilih. Daya discharge = maksimum dari 0 dan P. Perkiraan daya JK memakai jumlah sel.'],
    ['Integrasi','Trapesium pada timestamp aktual dan kanal terpisah. Periksa missing_s, missing_voltage_s dan coverage_pct.'],
    ['Beban','R = R₁/N, I teoritis = V/R, P per resistor = V²/R₁, C-rate aktual = |I|/Q efektif. Lihat basis tegangan.'],
    ['Statistik','Simpangan baku sampel (n−1). Missing_pct = 100 × (count−valid)/count per kanal, terpisah dari kehilangan paket.'],
    ['Regresi','y = slope × x + intercept. x = pembanding pada timestamp yang sama. R² regresi hanya jika variasi memadai.'],
    ['Deviasi statistik','Bias = rerata(y−x), MAE = rerata |y−x|, RMSE = akar rerata (y−x)². MAPE arus memerlukan |x| ≥ '+config.analysis.mapeMinReferenceA+' A.'],
    ['Kondisi stabil','Fase STABLE_DISCHARGE mengecualikan tepi langkah beban, celah waktu dan run yang terlalu pendek.'],
    ['CI 95%','Tidak diberikan untuk deret waktu tanpa bukti independensi dan normalitas.'],
    ['Acuan manual','10 memuat pasangan dalam satu rekaman validasi jika tersedia. Periksa ketertelusuran alat sebelum menyatakan akurasi.'],
    ['Historis','Metadata csv_asli dipertahankan untuk audit. LEGACY_UNVERIFIED tidak dipakai untuk perhitungan baru.'],
    ['Grafik','Grafik 13 memakai data tanpa interpolasi numerik. Garis antar titik tidak membuktikan adanya pengukuran di antaranya.']
  ]);
  await wb.commit();
  await withCharts(wb.stream.read(), stream, { sheetId:graph.id, count:legacy ? 0 : count, charts });
  return count;
}

module.exports = { ExportError, prepareSessionExport, writeSessionWorkbook, splitCanonicalCsv, toTable, SHEETS };
