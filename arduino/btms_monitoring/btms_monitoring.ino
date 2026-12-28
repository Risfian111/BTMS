// ARSIP firmware serial v1.3. Konfigurasi enam INA226 dan port berbeda
// dari perangkat CAN aktual. Gunakan BTMS_Mega_R100_REV5 untuk perangkat ini.
/* ============================================================================
   BTMS-LHP  |  Battery Monitoring & Annunciation
   Arduino Mega 2560 + 6x INA226 (TCA9548A) + 6x NTC + Nextion + SD + JK BMS

   Cahyo Okto Risfian / 2042231044
   Teknik Instrumentasi FV-ITS

   PERAN FIRMWARE INI
     Arduino = monitoring & annunciation layer (mendeteksi, TIDAK memutus).
     JK BMS  = protection layer (memutus MOSFET discharge).

   PERUBAHAN PENTING DARI VERSI SEBELUMNYA
     1. INA226 diinisialisasi SEKALI di setup(), tidak di dalam loop baca.
        Menulis register CONFIG me-restart konversi, sehingga pembacaan
        berikutnya belum selesai (16 avg x 1.1 ms x 2 = 35.2 ms per konversi).
     2. Pembacaan VBUS diperlakukan sebagai TEGANGAN SIMPUL KUMULATIF
        (vnode), bukan tegangan sel. Semua INA226 berbagi GND, sehingga
        INA226 #N membaca potensial simpul N terhadap negatif pack.
        Tegangan sel = selisih dua simpul berurutan.
     3. Arus dibaca dari 6 kanal (6 shunt seri = arus identik) lalu diambil
        MEDIAN. Sebaran antar kanal dipakai sebagai indikator kesehatan.
     4. Integrasi Ah/Wh memakai deadband, tidak lagi fabs() tanpa syarat,
        sehingga noise di sekitar 0 A tidak membuat SoC merosot saat idle.
     5. Telemetri ke Node.js berupa 1 baris JSON ber-checksum XOR @1 Hz.
     6. Nextion 115200 baud, hanya mengirim nilai yang berubah, memakai
        buffer char (bukan String) agar heap tidak terfragmentasi.
     7. SD card 1 Hz, file dibuka sekali dan di-flush berkala.

   PORT SERIAL
     Serial   (USB, 115200) -> Node.js dashboard
     Serial1  (pin 18/19, 115200) -> Nextion HMI
     Serial2  (pin 16/17, 9600)   -> JK BMS RS-485 (via MAX485)
   ========================================================================== */

#include <Wire.h>
#include <SPI.h>
#include <SD.h>
#include <math.h>

// ============================================================================
// 1. KONFIGURASI SISTEM
// ============================================================================

#define NUM_CELLS        6
#define FIRMWARE_VERSION "1.3"

// -- Ambang alarm (anunsiasi Arduino, bukan pemutusan) -----------------------
// Nilai ini HARUS sama dengan config/system.json di sisi Node.js.
const float CELL_OV_LIMIT          = 3.65;
const float CELL_UV_LIMIT          = 2.50;
const float OVERCURRENT_LIMIT      = 20.0;
const float OVER_TEMPERATURE_LIMIT = 45.0;

// -- Baterai ------------------------------------------------------------------
const float BATTERY_CAPACITY_AH = 30.0;

// -- Arus ---------------------------------------------------------------------
// CURRENT_SIGN membalik polaritas bila IN+/IN- shunt terpasang terbalik.
// Konvensi sistem: NEGATIF = discharge.
const float CURRENT_SIGN     = -1.0;
const float CURRENT_DEADBAND = 0.20;   // A, di bawah ini dianggap nol

// -- Interval (ms) ------------------------------------------------------------
const unsigned long SENSOR_INTERVAL    = 500;   // batas: konversi INA226 35 ms
const unsigned long TELEMETRY_INTERVAL = 1000;  // ke Node.js
const unsigned long HMI_INTERVAL       = 1000;  // ke Nextion
const unsigned long SD_LOG_INTERVAL    = 1000;  // black-box lokal
const unsigned long BMS_POLL_INTERVAL  = 1000;  // RS-485

// -- SD Card ------------------------------------------------------------------
#define SD_CS_PIN 53
const char* LOG_FILE = "BLACKBOX.CSV";
const uint8_t SD_FLUSH_EVERY = 10;

// -- JK BMS -------------------------------------------------------------------
// Set 1 setelah pemetaan offset frame diverifikasi (lihat bagian 10).
#define BMS_ENABLED    0
// Set 1 untuk mencetak frame mentah ke Serial guna pemetaan offset.
#define BMS_DUMP_RAW   0
#define MAX485_DE_PIN  22    // DE dan RE dijumper jadi satu

// ============================================================================
// 2. PIN & PARAMETER SENSOR
// ============================================================================

const uint8_t ntcPins[NUM_CELLS] = { A0, A1, A2, A3, A4, A5 };

const float NTC_R0       = 10000.0;
const float NTC_T0       = 298.15;
const float NTC_BETA     = 3950.0;
const float NTC_R_FIXED  = 10000.0;
const float ADC_REFERENCE  = 5.0;
const float ADC_RESOLUTION = 1023.0;

#define TCA9548A_ADDRESS 0x70
#define INA226_ADDRESS   0x40

#define INA226_CONFIG      0x00
#define INA226_SHUNT_VOLT  0x01
#define INA226_BUS_VOLT    0x02
#define INA226_POWER       0x03
#define INA226_CURRENT     0x04
#define INA226_CALIBRATION 0x05

// Shunt 100 A / 75 mV  ->  R = 0.075/100 = 0.00075 ohm
// CURRENT_LSB = 100/32768 = 0.0030517578 A
// CAL = 0.00512 / (CURRENT_LSB * R) = 2237
const float    CURRENT_LSB               = 0.0030517578;
const uint16_t INA226_CALIBRATION_VALUE  = 2237;

// CONFIG 0x4527 : 16 averaging, VBUSCT 1.1 ms, VSHCT 1.1 ms, continuous.
// Waktu konversi penuh = 16 * (1.1 + 1.1) = 35.2 ms.
const uint16_t INA226_CONFIG_VALUE = 0x4527;

// ============================================================================
// 3. STATE
// ============================================================================

float vnode[NUM_CELLS];              // tegangan simpul kumulatif (V)
float cellVoltage[NUM_CELLS];        // hasil pengurangan, untuk Nextion
float cellTemperature[NUM_CELLS];    // degC
float channelCurrent[NUM_CELLS];     // 6 pembacaan redundan (A)

bool  vnodeValid[NUM_CELLS];
bool  tempValid[NUM_CELLS];
bool  currentValid[NUM_CELLS];

float packVoltage  = 0.0;
float packCurrent  = 0.0;            // median 6 kanal
float packPower    = 0.0;
float consumedAh   = 0.0;
float consumedWh   = 0.0;
float SOC          = 100.0;

bool overVoltage = false, underVoltage = false;
bool overCurrent = false, overTemperature = false;
bool alarmActive = false;

unsigned long seqNumber = 0;
bool sdReady = false;
uint8_t sdWriteCount = 0;
File logFile;

// -- Moving average -----------------------------------------------------------
#define FILTER_SIZE 5
float vnodeBuf[NUM_CELLS][FILTER_SIZE];
float tempBuf[NUM_CELLS][FILTER_SIZE];
float currBuf[NUM_CELLS][FILTER_SIZE];
uint8_t filterIndex = 0;
bool filterPrimed = false;

// -- Timer --------------------------------------------------------------------
unsigned long lastSensorRead = 0, lastTelemetry = 0, lastHMI = 0;
unsigned long lastSDLog = 0, lastEnergyUpdate = 0, lastBmsPoll = 0;
unsigned long maxLoopTime = 0;

// -- Data JK BMS --------------------------------------------------------------
struct BmsData {
  bool  online;
  float cellV[NUM_CELLS];
  float current;
  int   soc;
  int   tmin, tmax;
  uint8_t status;      // bitfield proteksi
  unsigned long lastSeen;
};
BmsData bms;

// ============================================================================
// 4. I2C DASAR
// ============================================================================

void selectTCAChannel(uint8_t channel) {
  if (channel > 7) return;
  Wire.beginTransmission(TCA9548A_ADDRESS);
  Wire.write(1 << channel);
  Wire.endTransmission();
}

void writeINA226Register(uint8_t reg, uint16_t value) {
  Wire.beginTransmission(INA226_ADDRESS);
  Wire.write(reg);
  Wire.write((value >> 8) & 0xFF);
  Wire.write(value & 0xFF);
  Wire.endTransmission();
}

// ok=false bila I2C gagal. TIDAK PERNAH mengembalikan 0 diam-diam,
// karena 0 V akan memicu alarm undervoltage palsu.
uint16_t readINA226Register(uint8_t reg, bool *ok) {
  Wire.beginTransmission(INA226_ADDRESS);
  Wire.write(reg);
  if (Wire.endTransmission() != 0) { *ok = false; return 0; }

  Wire.requestFrom((uint8_t)INA226_ADDRESS, (uint8_t)2);
  if (Wire.available() < 2) { *ok = false; return 0; }

  uint16_t hi = Wire.read();
  uint16_t lo = Wire.read();
  *ok = true;
  return (hi << 8) | lo;
}

void initializeINA226() {
  writeINA226Register(INA226_CONFIG, INA226_CONFIG_VALUE);
  writeINA226Register(INA226_CALIBRATION, INA226_CALIBRATION_VALUE);
}

// ============================================================================
// 5. FILTER
// ============================================================================

float movingAverage(float buf[][FILTER_SIZE], uint8_t ch, float value) {
  buf[ch][filterIndex] = value;
  float sum = 0.0;
  for (uint8_t i = 0; i < FILTER_SIZE; i++) sum += buf[ch][i];
  return sum / FILTER_SIZE;
}

// ============================================================================
// 6. PEMBACAAN SENSOR
// ============================================================================

// Membaca tegangan simpul + arus dari setiap kanal.
// Satu kali select TCA per kanal, dua register dibaca berurutan.
void readAllChannels() {
  for (uint8_t i = 0; i < NUM_CELLS; i++) {
    selectTCAChannel(i);

    bool okV = false, okI = false;

    uint16_t rawBus = readINA226Register(INA226_BUS_VOLT, &okV);
    if (okV) {
      float v = rawBus * 0.00125;              // 1 LSB = 1.25 mV
      vnode[i] = movingAverage(vnodeBuf, i, v);
      vnodeValid[i] = true;
    } else {
      vnodeValid[i] = false;
    }

    int16_t rawCur = (int16_t)readINA226Register(INA226_CURRENT, &okI);
    if (okI) {
      float a = rawCur * CURRENT_LSB * CURRENT_SIGN;
      channelCurrent[i] = movingAverage(currBuf, i, a);
      currentValid[i] = true;
    } else {
      currentValid[i] = false;
    }
  }
}

// Pembacaan ganda: hasil pertama dibuang karena kapasitor sample-and-hold
// ADC Mega masih membawa muatan dari kanal sebelumnya (crosstalk).
float readNTC(uint8_t pin) {
  analogRead(pin);
  delayMicroseconds(200);
  int adc = analogRead(pin);

  if (adc <= 2 || adc >= 1021) return NAN;    // terbuka atau terhubung singkat

  float voltage = adc * ADC_REFERENCE / ADC_RESOLUTION;
  float resistance = NTC_R_FIXED * voltage / (ADC_REFERENCE - voltage);
  if (resistance <= 0) return NAN;

  float tK = 1.0 / ((1.0 / NTC_T0) + (log(resistance / NTC_R0) / NTC_BETA));
  return tK - 273.15;
}

void readAllNTC() {
  for (uint8_t i = 0; i < NUM_CELLS; i++) {
    float t = readNTC(ntcPins[i]);
    if (!isnan(t)) {
      cellTemperature[i] = movingAverage(tempBuf, i, t);
      tempValid[i] = true;
    } else {
      tempValid[i] = false;
    }
  }
}

// ============================================================================
// 7. TURUNAN
// ============================================================================

// Tegangan sel = selisih dua simpul berurutan.
// Hanya untuk Nextion; nilai resmi dihitung ulang di Node.js dengan
// tabel kalibrasi, sehingga penyetelan offset tidak perlu flash ulang.
void deriveCellVoltage() {
  for (uint8_t i = 0; i < NUM_CELLS; i++) {
    if (!vnodeValid[i] || (i > 0 && !vnodeValid[i - 1])) {
      cellVoltage[i] = NAN;
      continue;
    }
    cellVoltage[i] = (i == 0) ? vnode[0] : (vnode[i] - vnode[i - 1]);
  }
  packVoltage = vnodeValid[NUM_CELLS - 1] ? vnode[NUM_CELLS - 1] : NAN;
}

// Median lebih tahan terhadap satu kanal rusak dibanding rata-rata.
void deriveCurrent() {
  float valid[NUM_CELLS];
  uint8_t n = 0;
  for (uint8_t i = 0; i < NUM_CELLS; i++)
    if (currentValid[i]) valid[n++] = channelCurrent[i];

  if (n == 0) { packCurrent = NAN; return; }

  for (uint8_t i = 0; i < n - 1; i++)
    for (uint8_t j = i + 1; j < n; j++)
      if (valid[j] < valid[i]) { float t = valid[i]; valid[i] = valid[j]; valid[j] = t; }

  packCurrent = (n % 2) ? valid[n / 2] : (valid[n / 2 - 1] + valid[n / 2]) / 2.0;
}

void calculatePower() {
  packPower = (isnan(packVoltage) || isnan(packCurrent))
              ? NAN : packVoltage * packCurrent;
}

void calculateEnergy() {
  unsigned long now = millis();
  float dtHour = (now - lastEnergyUpdate) / 3600000.0;
  lastEnergyUpdate = now;

  if (isnan(packCurrent)) return;
  if (fabs(packCurrent) < CURRENT_DEADBAND) return;   // buang drift noise

  consumedAh += fabs(packCurrent) * dtHour;
  if (!isnan(packPower)) consumedWh += fabs(packPower) * dtHour;
}

// SoC indikatif hasil coulomb counting, bukan estimasi SoC berbasis model.
void calculateSOC() {
  SOC = 100.0 - (consumedAh / BATTERY_CAPACITY_AH * 100.0);
  if (SOC > 100.0) SOC = 100.0;
  if (SOC < 0.0)   SOC = 0.0;
}

// ============================================================================
// 8. ALARM (anunsiasi, tidak memutus arus)
// ============================================================================

void checkAlarms() {
  overVoltage = underVoltage = overCurrent = overTemperature = false;

  for (uint8_t i = 0; i < NUM_CELLS; i++) {
    if (isnan(cellVoltage[i])) continue;
    if (cellVoltage[i] >= CELL_OV_LIMIT) overVoltage  = true;
    if (cellVoltage[i] <= CELL_UV_LIMIT) underVoltage = true;
  }

  if (!isnan(packCurrent) && fabs(packCurrent) >= OVERCURRENT_LIMIT)
    overCurrent = true;

  for (uint8_t i = 0; i < NUM_CELLS; i++)
    if (tempValid[i] && cellTemperature[i] >= OVER_TEMPERATURE_LIMIT)
      overTemperature = true;

  alarmActive = overVoltage || underVoltage || overCurrent || overTemperature;
}

// ============================================================================
// 9. TELEMETRI KE NODE.JS
// ============================================================================
// Format: #<json>*<XOR hex>\n
// XOR dihitung atas seluruh karakter di antara '#' dan '*'.

char frameBuf[460];
char numBuf[14];

void appendFloat(int *p, float v, uint8_t prec) {
  if (isnan(v)) {
    *p += snprintf(frameBuf + *p, sizeof(frameBuf) - *p, "null");
  } else {
    dtostrf(v, 0, prec, numBuf);
    *p += snprintf(frameBuf + *p, sizeof(frameBuf) - *p, "%s", numBuf);
  }
}

void appendFloatArray(int *p, const char *key, float *arr,
                      bool *valid, uint8_t prec) {
  *p += snprintf(frameBuf + *p, sizeof(frameBuf) - *p, "\"%s\":[", key);
  for (uint8_t i = 0; i < NUM_CELLS; i++) {
    if (valid != NULL && !valid[i]) {
      *p += snprintf(frameBuf + *p, sizeof(frameBuf) - *p, "null");
    } else {
      appendFloat(p, arr[i], prec);
    }
    if (i < NUM_CELLS - 1)
      *p += snprintf(frameBuf + *p, sizeof(frameBuf) - *p, ",");
  }
  *p += snprintf(frameBuf + *p, sizeof(frameBuf) - *p, "],");
}

uint8_t bitmask(bool *flags) {
  uint8_t m = 0;
  for (uint8_t i = 0; i < NUM_CELLS; i++) if (flags[i]) m |= (1 << i);
  return m;
}

void sendTelemetry() {
  int p = 0;
  seqNumber++;

  p += snprintf(frameBuf + p, sizeof(frameBuf) - p,
                "{\"s\":%lu,\"t\":%lu,", seqNumber, millis());

  appendFloatArray(&p, "vn", vnode, vnodeValid, 4);
  appendFloatArray(&p, "i",  channelCurrent, currentValid, 3);
  appendFloatArray(&p, "tc", cellTemperature, tempValid, 2);

  p += snprintf(frameBuf + p, sizeof(frameBuf) - p,
                "\"fv\":%u,\"ft\":%u,\"fi\":%u,",
                bitmask(vnodeValid), bitmask(tempValid), bitmask(currentValid));

  p += snprintf(frameBuf + p, sizeof(frameBuf) - p, "\"ah\":");
  appendFloat(&p, consumedAh, 4);
  p += snprintf(frameBuf + p, sizeof(frameBuf) - p, ",\"wh\":");
  appendFloat(&p, consumedWh, 3);

  p += snprintf(frameBuf + p, sizeof(frameBuf) - p,
                ",\"a\":{\"ov\":%d,\"uv\":%d,\"oc\":%d,\"ot\":%d},",
                overVoltage, underVoltage, overCurrent, overTemperature);

  // Blok BMS. online=0 bila RS-485 belum aktif atau timeout.
  p += snprintf(frameBuf + p, sizeof(frameBuf) - p,
                "\"bms\":{\"ok\":%d", bms.online ? 1 : 0);
  if (bms.online) {
    p += snprintf(frameBuf + p, sizeof(frameBuf) - p, ",\"v\":[");
    for (uint8_t i = 0; i < NUM_CELLS; i++) {
      appendFloat(&p, bms.cellV[i], 3);
      if (i < NUM_CELLS - 1)
        p += snprintf(frameBuf + p, sizeof(frameBuf) - p, ",");
    }
    p += snprintf(frameBuf + p, sizeof(frameBuf) - p, "],\"i\":");
    appendFloat(&p, bms.current, 2);
    p += snprintf(frameBuf + p, sizeof(frameBuf) - p,
                  ",\"soc\":%d,\"tmin\":%d,\"tmax\":%d,\"st\":%u",
                  bms.soc, bms.tmin, bms.tmax, bms.status);
  }
  p += snprintf(frameBuf + p, sizeof(frameBuf) - p, "},\"lt\":%lu}", maxLoopTime);

  uint8_t checksum = 0;
  for (int i = 0; i < p; i++) checksum ^= (uint8_t)frameBuf[i];

  Serial.print('#');
  Serial.print(frameBuf);
  Serial.print('*');
  if (checksum < 0x10) Serial.print('0');
  Serial.println(checksum, HEX);

  maxLoopTime = 0;
}

// ============================================================================
// 10. JK BMS (RS-485)
// ============================================================================
/*  PERINGATAN JUJUR
    Peta offset frame JK BMS berbeda antar seri (JK-B, JK-BD, JK02).
    Kode di bawah menangani framing dan verifikasi checksum, TETAPI
    pemetaan offset data HARUS Anda verifikasi sendiri terhadap manual
    protokol BMS Anda. Prosedurnya:
      1. Set BMS_DUMP_RAW 1, biarkan BMS_ENABLED 0.
      2. Amati frame heksa yang tercetak di Serial Monitor.
      3. Cocokkan nilai tegangan sel yang terbaca di aplikasi JK
         dengan pasangan byte pada frame.
      4. Isi decodeBmsFrame() lalu set BMS_ENABLED 1.
    Sebelum langkah itu selesai, bms.online tetap 0 dan dashboard
    menampilkan kolom BMS sebagai tidak tersedia. Jangan mengarang angka. */

uint8_t bmsBuf[128];
uint8_t bmsLen = 0;

void bmsSetTransmit(bool tx) {
  digitalWrite(MAX485_DE_PIN, tx ? HIGH : LOW);
}

void bmsRequestStatus() {
  // Frame permintaan status umum JK: 0x4E 0x57 <len> ... 0x68 <checksum>
  const uint8_t req[] = {
    0x4E, 0x57, 0x00, 0x13, 0x00, 0x00, 0x00, 0x00,
    0x06, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x68,
    0x00, 0x00, 0x01, 0x29
  };
  bmsSetTransmit(true);
  Serial2.write(req, sizeof(req));
  Serial2.flush();
  bmsSetTransmit(false);
  bmsLen = 0;
}

bool bmsChecksumOk(uint8_t *buf, uint8_t len) {
  if (len < 6) return false;
  uint16_t sum = 0;
  for (uint8_t i = 0; i < len - 2; i++) sum += buf[i];
  uint16_t given = ((uint16_t)buf[len - 2] << 8) | buf[len - 1];
  return sum == given;
}

void decodeBmsFrame(uint8_t *buf, uint8_t len) {
  // TODO: isi setelah offset diverifikasi (lihat prosedur di atas).
  // Selama fungsi ini kosong, bms.online tetap false.
  (void)buf; (void)len;
}

void pollBms() {
  while (Serial2.available() && bmsLen < sizeof(bmsBuf)) {
    bmsBuf[bmsLen++] = Serial2.read();
  }

  if (bmsLen >= 8 && bmsChecksumOk(bmsBuf, bmsLen)) {
#if BMS_DUMP_RAW
    Serial.print("!BMSRAW ");
    for (uint8_t i = 0; i < bmsLen; i++) {
      if (bmsBuf[i] < 0x10) Serial.print('0');
      Serial.print(bmsBuf[i], HEX); Serial.print(' ');
    }
    Serial.println();
#endif
#if BMS_ENABLED
    decodeBmsFrame(bmsBuf, bmsLen);
    bms.online = true;
    bms.lastSeen = millis();
#endif
    bmsLen = 0;
  }

  if (bms.online && (millis() - bms.lastSeen > 3000)) bms.online = false;
}

// ============================================================================
// 11. NEXTION
// ============================================================================
// Hanya mengirim nilai yang berubah. Pada 9600 baud, 20 perintah tiap
// 500 ms melebihi kapasitas kanal dan memblokir loop utama.

char nxCache[16][16];

void nextionCommand(const char *cmd) {
  Serial1.print(cmd);
  Serial1.write(0xFF); Serial1.write(0xFF); Serial1.write(0xFF);
}

void nextionSetText(uint8_t slot, const char *component, const char *value) {
  if (strcmp(nxCache[slot], value) == 0) return;      // tidak berubah
  strncpy(nxCache[slot], value, sizeof(nxCache[slot]) - 1);
  nxCache[slot][sizeof(nxCache[slot]) - 1] = '\0';

  char cmd[40];
  snprintf(cmd, sizeof(cmd), "%s.txt=\"%s\"", component, value);
  nextionCommand(cmd);
}

void updateNextion() {
  char comp[10], val[16];

  for (uint8_t i = 0; i < NUM_CELLS; i++) {
    snprintf(comp, sizeof(comp), "tV%d", i + 1);
    if (isnan(cellVoltage[i])) snprintf(val, sizeof(val), "---");
    else { dtostrf(cellVoltage[i], 0, 3, numBuf);
           snprintf(val, sizeof(val), "%s V", numBuf); }
    nextionSetText(i, comp, val);
  }

  for (uint8_t i = 0; i < NUM_CELLS; i++) {
    snprintf(comp, sizeof(comp), "tT%d", i + 1);
    if (!tempValid[i]) snprintf(val, sizeof(val), "---");
    else { dtostrf(cellTemperature[i], 0, 1, numBuf);
           snprintf(val, sizeof(val), "%s C", numBuf); }
    nextionSetText(6 + i, comp, val);
  }

  if (isnan(packVoltage)) snprintf(val, sizeof(val), "---");
  else { dtostrf(packVoltage, 0, 2, numBuf); snprintf(val, sizeof(val), "%s V", numBuf); }
  nextionSetText(12, "tPackV", val);

  if (isnan(packCurrent)) snprintf(val, sizeof(val), "---");
  else { dtostrf(packCurrent, 0, 2, numBuf); snprintf(val, sizeof(val), "%s A", numBuf); }
  nextionSetText(13, "tCurrent", val);

  dtostrf(SOC, 0, 1, numBuf);
  snprintf(val, sizeof(val), "%s %%", numBuf);
  nextionSetText(14, "tSOC", val);

  nextionSetText(15, "tStatus", alarmActive ? "ALARM" : "NORMAL");
}

// ============================================================================
// 12. SD CARD (black-box cadangan)
// ============================================================================

void initializeSD() {
  pinMode(SD_CS_PIN, OUTPUT);
  digitalWrite(SD_CS_PIN, HIGH);

  if (!SD.begin(SD_CS_PIN)) { sdReady = false; return; }

  logFile = SD.open(LOG_FILE, FILE_WRITE);
  if (!logFile) { sdReady = false; return; }

  if (logFile.size() == 0) {
    logFile.println(F("time_ms,seq,vn1,vn2,vn3,vn4,vn5,vn6,"
                      "cell1,cell2,cell3,cell4,cell5,cell6,"
                      "t1,t2,t3,t4,t5,t6,pack_V,current_A,power_W,"
                      "ah,wh,soc,OV,UV,OC,OT,alarm"));
  }
  // Penanda boot: memisahkan sesi di dalam satu file.
  logFile.println(F("# BOOT"));
  logFile.flush();
  sdReady = true;
}

void printCsvFloat(float v, uint8_t prec) {
  if (isnan(v)) logFile.print("");
  else logFile.print(v, prec);
  logFile.print(',');
}

void logToSD() {
  if (!sdReady) return;

  logFile.print(millis()); logFile.print(',');
  logFile.print(seqNumber); logFile.print(',');

  for (uint8_t i = 0; i < NUM_CELLS; i++)
    printCsvFloat(vnodeValid[i] ? vnode[i] : NAN, 4);
  for (uint8_t i = 0; i < NUM_CELLS; i++)
    printCsvFloat(cellVoltage[i], 4);
  for (uint8_t i = 0; i < NUM_CELLS; i++)
    printCsvFloat(tempValid[i] ? cellTemperature[i] : NAN, 2);

  printCsvFloat(packVoltage, 3);
  printCsvFloat(packCurrent, 3);
  printCsvFloat(packPower, 2);
  printCsvFloat(consumedAh, 4);
  printCsvFloat(consumedWh, 3);
  printCsvFloat(SOC, 2);

  logFile.print(overVoltage); logFile.print(',');
  logFile.print(underVoltage); logFile.print(',');
  logFile.print(overCurrent); logFile.print(',');
  logFile.print(overTemperature); logFile.print(',');
  logFile.println(alarmActive);

  if (++sdWriteCount >= SD_FLUSH_EVERY) { logFile.flush(); sdWriteCount = 0; }
}

// ============================================================================
// 13. SETUP
// ============================================================================

void setup() {
  Serial.begin(115200);      // -> Node.js
  Serial1.begin(115200);     // -> Nextion (ubah baud di Nextion Editor)
  Serial2.begin(9600);       // -> JK BMS RS-485

  pinMode(MAX485_DE_PIN, OUTPUT);
  bmsSetTransmit(false);

  Wire.begin();
  Wire.setClock(100000);

  for (uint8_t i = 0; i < NUM_CELLS; i++) {
    pinMode(ntcPins[i], INPUT);
    vnodeValid[i] = tempValid[i] = currentValid[i] = false;
    cellVoltage[i] = NAN;
    for (uint8_t j = 0; j < FILTER_SIZE; j++) {
      vnodeBuf[i][j] = 3.2 * (i + 1);
      tempBuf[i][j]  = 25.0;
      currBuf[i][j]  = 0.0;
    }
  }
  for (uint8_t i = 0; i < 16; i++) nxCache[i][0] = '\0';

  bms.online = false;
  bms.status = 0;

  // Inisialisasi INA226 SEKALI. Tidak diulang di loop.
  for (uint8_t i = 0; i < NUM_CELLS; i++) {
    selectTCAChannel(i);
    initializeINA226();
  }
  delay(100);   // tunggu konversi pertama (35 ms) selesai

  initializeSD();

  unsigned long now = millis();
  lastSensorRead = lastTelemetry = lastHMI = now;
  lastSDLog = lastEnergyUpdate = lastBmsPoll = now;

  // Baris informasi diawali '!' agar parser Node.js mengabaikannya.
  Serial.print(F("!BOOT BTMS firmware v")); Serial.print(F(FIRMWARE_VERSION));
  Serial.print(F(" cells=")); Serial.print(NUM_CELLS);
  Serial.print(F(" sd=")); Serial.print(sdReady ? F("OK") : F("FAIL"));
  Serial.print(F(" bms=")); Serial.println(BMS_ENABLED ? F("ON") : F("OFF"));
}

// ============================================================================
// 14. LOOP
// ============================================================================

void loop() {
  unsigned long loopStart = millis();
  unsigned long now = loopStart;

  if (now - lastSensorRead >= SENSOR_INTERVAL) {
    lastSensorRead = now;

    readAllChannels();
    readAllNTC();
    deriveCellVoltage();
    deriveCurrent();
    calculatePower();
    calculateEnergy();
    calculateSOC();
    checkAlarms();

    if (++filterIndex >= FILTER_SIZE) { filterIndex = 0; filterPrimed = true; }
  }

  if (now - lastBmsPoll >= BMS_POLL_INTERVAL) {
    lastBmsPoll = now;
#if BMS_ENABLED || BMS_DUMP_RAW
    bmsRequestStatus();
#endif
  }
  pollBms();

  if (now - lastTelemetry >= TELEMETRY_INTERVAL) {
    lastTelemetry = now;
    sendTelemetry();
  }

  if (now - lastHMI >= HMI_INTERVAL) {
    lastHMI = now;
    updateNextion();
  }

  if (now - lastSDLog >= SD_LOG_INTERVAL) {
    lastSDLog = now;
    logToSD();
  }

  unsigned long elapsed = millis() - loopStart;
  if (elapsed > maxLoopTime) maxLoopTime = elapsed;
}
