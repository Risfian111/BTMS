// BTMS Mega 2560 REV5, berdasarkan lampiran REV4.
// Hanya monitoring. Pin, register JK, urutan kolom lama dan ID lama dipertahankan.
// ADC dan arus int32 ditambahkan melalui ID standar 0x108..0x10A.
// R_LOOP_OHM adalah estimasi ekuivalen kabel, konektor dan jejak PCB.
// R100 diasumsikan berada di antara terminal sense. Verifikasi independen diperlukan.
// PREVIEW mengirim arus mentah di 0x103. 0x104 dan 0x108 selalu mentah.
#include "can_pack.h"
#define EXTRA_CAL_CSV 1

// CAN DIAGNOSTIC + NONBLOCKING RS485
// BTMS: JK BMS 6S + INA226 + MCP2515 + 6 NTC (Arduino Mega 2560).
// NTC A0-A5, kalibrasi dua titik sesuai kode asal.
// CAN tambahan: 0x102 (NTC 1-3), 0x107 (NTC 4-6).
// CSV: kolom baru ditambahkan di akhir, kolom lama tetap berurutan.
// USB Serial 9600: Excel atau Serial Monitor secara bergantian.
// Serial1 115200: JK BMS, D18 TX / D19 RX, adapter auto-direction.
// I2C D20 SDA / D21 SCL. CAN software SPI: D49 MOSI, D51 MISO, D47 SCK, D53 CS.
// Monitoring saja, bukan pengendali proteksi. ERROR/UNKNOWN bukan kondisi aman.
// Register JK BMS dan pemetaan alarm dipertahankan dari kode pengguna, belum tervalidasi ulang.
// CAN 0x103 mempertahankan format int16 mA; di luar range flag valid=0.
// Putus charger/beban selama uji komunikasi. Periksa supply 5V modul terlebih dahulu.

#include <Arduino.h>
#include <Wire.h>
#include <math.h>

// ==================================================
// KONFIGURASI JK BMS DAN EXCEL DATA STREAMER
// ==================================================
#define BMS_ADDRESS       0x01
#define BAUD_BMS          115200
#define BAUD_EXCEL        9600

#define REG_TEGANGAN      0x1200
#define REG_ARUS_BMS      0x1298   // offset 0x0098 dari blok 0x1200
#define REG_STATUS_ALARM  0x12A0   // offset 0x00A0 dari blok 0x1200
#define JUMLAH_SEL        6
#define TIMEOUT_MS        1000
#define CAN_DIAGNOSTICS   1  // 1: tambah kolom diagnostik CSV; 0: 46 kolom dasar sebelum EXTRA_CAL_CSV
const uint32_t CAN_PERIOD_MS = 1000;
const uint32_t CAN_REINIT_MS = 2000;
const uint8_t CAN_FRAME_GAP_MS = 20;
const uint32_t BMS_STALE_MS = 5000;
const uint32_t BMS_GAP_MS = 250;

// ==================================================
// KONFIGURASI INA226 OUTPUT PACK
// Shunt eksternal: 75 mV / 100 A
// Resistansi shunt = 0.00075 ohm
// ==================================================
#define INA_ADDR          0x40

float inaRawA = NAN, inaCandidateA = NAN;
bool inaRawOK = false;

bool convertINA(float mv, float &selected) {
  inaRawA = inaRawAmp(mv);
  inaRawOK = inaInRange(inaRawA);
  inaCandidateA = NAN;
  if (!inaRawOK) return false;
  if (INA_CAL_MODE != 0) {
    const float estimate = inaEstimateAmp(inaRawA);
    if (inaInRange(estimate)) inaCandidateA = estimate;
  }
  selected = INA_CAL_MODE == 2 ? inaCandidateA : inaRawA;
  return isfinite(selected) && (INA_CAL_MODE != 2 || inModelRange(selected));
}

bool statusINA = false;       // Status inisialisasi sensor
bool statusINAData = false;   // Status pembacaan INA226 pada siklus terakhir

float packV_V = 0.0f;
float packShunt_mV = 0.0f;
float packArus_A = 0.0f;
float packDaya_W = 0.0f;

// ==================================================
// KONFIGURASI CAN MCP2515 - PCB PANEL AKTUAL (J1)
// SI/MOSI D49, SO/MISO D51, SCK D47, CS D53, INT D45.
// Software SPI mode 0. Jangan panggil SPI.begin() pada PCB ini.
// Kristal 8 MHz, CAN 250 kbps, standard ID 11 bit.
// ==================================================
#define CAN_CS   53
#define CAN_MOSI 49
#define CAN_MISO 51
#define CAN_SCK  47
#define CAN_INT  45

bool canBusOffLatched = false;       // bus-off: reset manual setelah pemeriksaan bus
uint32_t lastCANInitAttempt = 0;
uint32_t totalCANInitAttempt = 0;
uint32_t lastCANCycle = 0;
bool canSPIReadback = false;
uint8_t canStatDiag = 0, canCtrlDiag = 0, canTEC = 0, canREC = 0;
uint8_t canEFLG = 0, canTXCTRL = 0;
bool statusCAN = false;              // Status inisialisasi MCP2515
bool statusCANSiklus = false;         // Status pengiriman siklus terakhir
uint8_t nomorUrutCAN = 0;

uint32_t totalCANTxOK = 0;            // Jumlah frame CAN berhasil dikirim
uint32_t totalCANTxFail = 0;          // Jumlah frame CAN gagal (satu percobaan per frame)
uint8_t canFailPerCycle = 0;          // Jumlah kegagalan pada siklus terakhir

// Status masing-masing frame pada siklus terakhir
bool tx100OK = false;
bool tx101OK = false;
bool tx103OK = false;
bool tx104OK = false;
bool tx105OK = false;
bool tx106OK = false;
bool tx102OK = false;
bool tx107OK = false;
bool tx108OK = false, tx109OK = false, tx10AOK = false;

// ==================================================
// KONFIGURASI 6 NTC - KALIBRASI DUA TITIK
// ==================================================
const uint8_t JUMLAH_NTC = 6;
const uint8_t NTC_PIN[JUMLAH_NTC] = {A0, A1, A2, A3, A4, A5};
const float VREF = 5.0f;
const float ADC_MAX = 1023.0f;
const float V_LOW = 2.66f;
const float T_LOW_BASE = 19.9f;
const float V_HIGH = 2.23f;
const float T_HIGH_BASE = 24.6f;
const float OFFSET[JUMLAH_NTC] = {
  1.56f, 1.98f, 1.86f, 0.16f, 1.24f, 0.68f
};
const float REF_LOW = 19.5f;
const float REF_HIGH = 29.0f;
const float SENSOR_HIGH[JUMLAH_NTC] = {
  25.00f, 25.07f, 24.89f, 23.56f, 24.36f, 23.72f
};

float temperature[JUMLAH_NTC] = {0};
bool ntcValid[JUMLAH_NTC] = {false};

// Tetap gunakan pembacaan pertama setelah settling sesuai REV4.
// Empat pembacaan tambahan memeriksa rail serta rentang ADC tanpa
// mengganti lonjakan suhu dengan nilai rata-rata.
constexpr uint8_t ADC_SAMPLES = 5;
uint16_t ntcAdc[JUMLAH_NTC], adcLow[JUMLAH_NTC], adcHigh[JUMLAH_NTC];

void bacaNTC() {
  for (uint8_t i = 0; i < JUMLAH_NTC; i++) {
    analogRead(NTC_PIN[i]);
    delay(2);
    const int adcValue = analogRead(NTC_PIN[i]);
    ntcAdc[i] = adcLow[i] = adcHigh[i] = adcValue;
    for (uint8_t k = 1; k < ADC_SAMPLES; ++k) {
      uint16_t diagnostic = analogRead(NTC_PIN[i]);
      if (diagnostic < adcLow[i]) adcLow[i] = diagnostic;
      if (diagnostic > adcHigh[i]) adcHigh[i] = diagnostic;
    }
    ntcValid[i] = false;
    temperature[i] = NAN;
    if (adcLow[i] == 0 || adcHigh[i] >= ADC_MAX) continue;

    float voltage = adcValue * (VREF / ADC_MAX);
    float temperatureBase = T_LOW_BASE +
      ((voltage - V_LOW) * (T_HIGH_BASE - T_LOW_BASE) /
       (V_HIGH - V_LOW));

    float temperatureSensor = temperatureBase + OFFSET[i];
    float t = REF_LOW +
      ((temperatureSensor - REF_LOW) * (REF_HIGH - REF_LOW) /
       (SENSOR_HIGH[i] - REF_LOW));

    if (!isfinite(t)) continue;
    temperature[i] = t;
    ntcValid[i] = true;
  }
}

bool semuaNTCValid() {
  for (uint8_t i = 0; i < JUMLAH_NTC; i++) {
    if (!ntcValid[i]) return false;
  }
  return true;
}

// ==================================================
// DATA TEGANGAN SEL BATERAI
// ==================================================
float teganganSel[JUMLAH_SEL] = {0};
bool statusTeganganBMS = false;

float arusBMS_A = 0.0f;
bool statusArusBMS = false;
uint32_t alarmBMS = 0;
bool statusAlarmBMS = false;

// Bit alarm JK BMS RS485 Modbus V1.0 (1 = proteksi/alarm aktif)
#define BIT_CELL_OVP       4
#define BIT_BAT_OVP        5
#define BIT_CHARGE_OCP     6
#define BIT_CELL_UVP       11
#define BIT_BAT_UVP        12
#define BIT_DISCHARGE_OCP  13

// ==================================================
// FUNGSI KONVERSI DATA CAN
// ==================================================

// Tanpa saturasi. Pemanggil harus memeriksa rentang sebelum konversi.
int16_t floatKeI16(float value) {
  return int16_t(roundedSigned(value));
}

// Mengubah tegangan volt menjadi millivolt
uint16_t teganganKe_mV(float volt) {
  if (!isfinite(volt) || volt <= 0.0f) {
    return 0;
  }

  return uint16_t(roundedSigned(volt * 1000.0f));
}

// ==================================================
// SOFTWARE SPI DAN DRIVER MCP2515 (TX buffer 0)
// ==================================================
uint8_t softSPI(uint8_t out) {
  uint8_t in = 0;
  for (uint8_t i = 0; i < 8; i++) {
    digitalWrite(CAN_MOSI, (out & 0x80) ? HIGH : LOW);
    out <<= 1;
    delayMicroseconds(2);
    digitalWrite(CAN_SCK, HIGH);
    delayMicroseconds(2);
    in = (in << 1) | (digitalRead(CAN_MISO) ? 1 : 0);
    digitalWrite(CAN_SCK, LOW);
  }
  return in;
}

uint8_t mcpRead(uint8_t reg) {
  digitalWrite(CAN_CS, LOW);
  softSPI(0x03); softSPI(reg);
  uint8_t value = softSPI(0);
  digitalWrite(CAN_CS, HIGH);
  return value;
}

void mcpWrite(uint8_t reg, uint8_t value) {
  digitalWrite(CAN_CS, LOW);
  softSPI(0x02); softSPI(reg); softSPI(value);
  digitalWrite(CAN_CS, HIGH);
}

void mcpModify(uint8_t reg, uint8_t mask, uint8_t value) {
  digitalWrite(CAN_CS, LOW);
  softSPI(0x05); softSPI(reg); softSPI(mask); softSPI(value);
  digitalWrite(CAN_CS, HIGH);
}

bool mcpWaitMode(uint8_t mode) {
  unsigned long start = millis();
  do {
    if ((mcpRead(0x0E) & 0xE0) == mode) return true;
  } while (millis() - start < 50);
  return false;
}

bool initCAN() {
  digitalWrite(CAN_CS, HIGH); pinMode(CAN_CS, OUTPUT);
  digitalWrite(CAN_MOSI, LOW); pinMode(CAN_MOSI, OUTPUT);
  digitalWrite(CAN_SCK, LOW); pinMode(CAN_SCK, OUTPUT);
  pinMode(CAN_MISO, INPUT); pinMode(CAN_INT, INPUT);
  digitalWrite(CAN_CS, LOW); softSPI(0xC0); digitalWrite(CAN_CS, HIGH);
  delay(20);
  if (!mcpWaitMode(0x80)) return false;
  // Pola nonzero: memverifikasi SPI, bukan hanya CANSTAT=0x00.
  mcpWrite(0x2A, 0x03);
  if (mcpRead(0x2A) != 0x03) return false;

  // Fosc=8MHz, BRP=0, 16 TQ: sync=1, prop=2, PS1=7, PS2=6.
  // 8MHz / (2 * 16) = 250kbps; sample point 62.5%.
  mcpWrite(0x2A, 0x00); // CNF1
  mcpWrite(0x29, 0xB1); // CNF2
  mcpWrite(0x28, 0x05); // CNF3
  if (mcpRead(0x2A) != 0x00 || mcpRead(0x29) != 0xB1 ||
      (mcpRead(0x28) & 0xC7) != 0x05) return false;
  mcpWrite(0x60, 0x60); // konfigurasi RX seperti sketch uji
  mcpWrite(0x70, 0x60);
  mcpWrite(0x2B, 0x00); // polling, interrupt tidak digunakan
  mcpWrite(0x2C, 0x00); // CANINTF
  mcpWrite(0x30, 0x00); // TXB0CTRL
  // Normal mode + one-shot; satu percobaan setiap ID dan siklus.
  mcpWrite(0x0F, 0x08);
  return mcpWaitMode(0x00) && ((mcpRead(0x0F) & 0xE8) == 0x08);
}

// CNF2/CNF3 nonzero dapat membedakan mode normal dari pembacaan SPI semua 0.
bool checkCANRegisters() {
  canStatDiag = mcpRead(0x0E);
  canCtrlDiag = mcpRead(0x0F);
  canSPIReadback = mcpRead(0x2A) == 0x00 &&
                   mcpRead(0x29) == 0xB1 &&
                   (mcpRead(0x28) & 0xC7) == 0x05;
  if (!canSPIReadback) {
    canTEC = canREC = canEFLG = canTXCTRL = 0;
    return false;
  }
  canTEC = mcpRead(0x1C);
  canREC = mcpRead(0x1D);
  canEFLG = mcpRead(0x2D);
  canTXCTRL = mcpRead(0x30);
  if (canEFLG & 0x20) canBusOffLatched = true;
  return (canStatDiag & 0xE0) == 0 &&
         (canCtrlDiag & 0xE8) == 0x08;
}

void serviceCANHealth() {
  if (statusCAN && !checkCANRegisters()) statusCAN = false;
  if (canBusOffLatched) return;
  if (!statusCAN && (totalCANInitAttempt == 0 ||
      millis() - lastCANInitAttempt >= CAN_REINIT_MS)) {
    lastCANInitAttempt = millis();
    totalCANInitAttempt++;
    bool initOK = initCAN();
    bool registersOK = checkCANRegisters();
    statusCAN = initOK && registersOK;
  }
}

bool mcpSendOnce(uint16_t id, const uint8_t *data, uint8_t len) {
  if (!checkCANRegisters()) { statusCAN = false; return false; }
  if (canBusOffLatched || (canTXCTRL & 0x08)) return false;
  // Penulisan register per byte mengikuti sketch normal TX yang lulus uji.
  mcpWrite(0x2C, 0x00);
  mcpWrite(0x30, 0x00);
  mcpWrite(0x31, (uint8_t)(id >> 3));
  mcpWrite(0x32, (uint8_t)((id & 7) << 5));
  mcpWrite(0x33, 0);
  mcpWrite(0x34, 0);
  mcpWrite(0x35, len);
  for (uint8_t i = 0; i < len; i++) mcpWrite(0x36 + i, data[i]);
  digitalWrite(CAN_CS, LOW); softSPI(0x81); digitalWrite(CAN_CS, HIGH);
  unsigned long start = millis();
  uint8_t ctrl;
  do {
    ctrl = mcpRead(0x30);
    if (!(ctrl & 0x08)) break;
  } while (millis() - start < 100);
  uint8_t flags = mcpRead(0x2C);
  bool ok = (flags & 0x04) && !(ctrl & 0x78);
  if (ctrl & 0x08) {
    mcpModify(0x0F, 0x10, 0x10);
    start = millis();
    while ((mcpRead(0x30) & 0x08) && millis() - start < 20) {}
    mcpModify(0x0F, 0x10, 0);
  }
  if (!checkCANRegisters()) { statusCAN = false; return false; }
  return ok && !canBusOffLatched;
}

bool kirimFrameCAN(uint16_t id, uint8_t *data, uint8_t panjang) {
  // One-shot: satu pengiriman per ID agar error tidak menumpuk karena retry.
  if (statusCAN && !canBusOffLatched && panjang <= 8 && id <= 0x7FF &&
      mcpSendOnce(id, data, panjang)) {
    totalCANTxOK++;
    return true;
  }
  totalCANTxFail++;
  canFailPerCycle++;
  return false;
}

// ==================================================
// CAN ID 0x100
// DATA[0..5] = tegangan sel 1-3 dalam mV
// DATA[6]    = status BMS
// DATA[7]    = nomor urut
// ==================================================
bool kirimSel1Sampai3() {
  uint8_t data[8] = {0};

  for (uint8_t i = 0; i < 3; i++) {
    uint16_t mv = statusTeganganBMS
                    ? teganganKe_mV(teganganSel[i])
                    : 0;

    putU16(data, i * 2, mv);
  }

  data[6] = statusTeganganBMS ? 1 : 0;
  data[7] = nomorUrutCAN;

  return kirimFrameCAN(0x100, data, 8);
}

// ==================================================
// CAN ID 0x101
// DATA[0..5] = tegangan sel 4-6 dalam mV
// DATA[6]    = status BMS
// DATA[7]    = nomor urut
// ==================================================
bool kirimSel4Sampai6() {
  uint8_t data[8] = {0};

  for (uint8_t i = 0; i < 3; i++) {
    uint16_t mv = statusTeganganBMS
                    ? teganganKe_mV(teganganSel[i + 3])
                    : 0;

    putU16(data, i * 2, mv);
  }

  data[6] = statusTeganganBMS ? 1 : 0;
  data[7] = nomorUrutCAN;

  return kirimFrameCAN(0x101, data, 8);
}

// ==================================================
// CAN ID 0x103
// DATA[0..1] = tegangan bus INA226 dalam mV
// DATA[2..3] = arus pack dalam mA, signed int16
// DATA[4..5] = daya pack dalam W, signed int16
// DATA[6]    = status INA226
// DATA[7]    = nomor urut
// ==================================================
bool kirimDataPack() {
  uint8_t data[8];
  encodePack103(data, nomorUrutCAN, statusINAData, packV_V, packArus_A);
  return kirimFrameCAN(0x103, data, 8);
}

bool kirimDataPack32() {
  uint8_t data[8];
  encodePack108(data, nomorUrutCAN, inaRawOK, packV_V, inaRawA, packArus_A);
  return kirimFrameCAN(0x108, data, 8);
}

bool kirimAdc(uint16_t id, uint8_t start) {
  uint8_t data[8] = {};
  for (uint8_t i = 0; i < 3; ++i) {
    const uint8_t sensor = start + i;
    putU16(data, i * 2, ntcAdc[sensor]);
    if (adcLow[sensor] == 0) data[6] |= uint8_t(1U << i);
    if (adcHigh[sensor] >= ADC_MAX) data[6] |= uint8_t(1U << (3 + i));
  }
  data[7] = nomorUrutCAN;
  return kirimFrameCAN(id, data, 8);
}

// ==================================================
// CAN ID 0x104
// DATA[0..1] = tegangan shunt, satuan 0.01 mV
// DATA[2]    = status INA226
// DATA[3]    = nomor urut
// ==================================================
bool kirimShuntINA() {
  uint8_t data[8] = {0};

  int16_t shunt_001mV = inaRawOK
      ? floatKeI16(packShunt_mV * 100.0f)
      : 0;

  putU16(data, 0, (uint16_t)shunt_001mV);

  data[2] = inaRawOK ? 1 : 0;
  data[3] = nomorUrutCAN;

  return kirimFrameCAN(0x104, data, 8);
}

// CAN ID 0x105: arus JK BMS dalam mA, signed INT32 big-endian.
// DATA[4] = status pembacaan; DATA[5] = nomor urut.
bool kirimArusBMSCAN() {
  uint8_t data[8] = {0};
  int32_t arus_mA = statusArusBMS
      ? (int32_t)roundf(arusBMS_A * 1000.0f) : 0;
  uint32_t raw = (uint32_t)arus_mA;
  data[0] = (raw >> 24) & 0xFF;
  data[1] = (raw >> 16) & 0xFF;
  data[2] = (raw >> 8) & 0xFF;
  data[3] = raw & 0xFF;
  data[4] = statusArusBMS ? 1 : 0;
  data[5] = nomorUrutCAN;
  return kirimFrameCAN(0x105, data, 8);
}

// CAN ID 0x106: raw status alarm UINT32 big-endian.
// DATA[4] = status pembacaan alarm; DATA[5] = nomor urut.
bool kirimAlarmBMSCAN() {
  uint8_t data[8] = {0};
  uint32_t raw = statusAlarmBMS ? alarmBMS : 0;
  data[0] = (raw >> 24) & 0xFF;
  data[1] = (raw >> 16) & 0xFF;
  data[2] = (raw >> 8) & 0xFF;
  data[3] = raw & 0xFF;
  data[4] = statusAlarmBMS ? 1 : 0;
  data[5] = nomorUrutCAN;
  return kirimFrameCAN(0x106, data, 8);
}

// ==================================================
// CAN 0x102: NTC 1-3; CAN 0x107: NTC 4-6.
// DATA[0..5] = tiga temperatur signed int16 big-endian, satuan 0.01 C.
// DATA[6] = validity bitmask lokal (bit 0,1,2 = kanal pertama,kedua,ketiga).
// DATA[7] = nomor urut yang sama dengan frame lain pada siklus ini.
// Nilai 0 pada kanal invalid bukan temperatur 0 C; periksa bit valid.
// ==================================================
bool kirimNTCCAN(uint16_t id, uint8_t awal) {
  uint8_t data[8] = {0};
  for (uint8_t i = 0; i < 3; i++) {
    uint8_t kanal = awal + i;
    float centiC = temperature[kanal] * 100.0f;
    if (ntcValid[kanal] && isfinite(centiC) &&
        centiC >= -32768.0f && centiC <= 32767.0f) {
      putU16(data, i * 2, (uint16_t)floatKeI16(centiC));
      data[6] |= (uint8_t)(1U << i);
    }
  }
  data[7] = nomorUrutCAN;
  return kirimFrameCAN(id, data, 8);
}

// ==================================================
// MENGIRIM SEMUA DATA MELALUI CAN BUS
// ==================================================
void kirimSemuaDataCAN() {
  canFailPerCycle = 0;

  // Setiap frame dikirim dan dievaluasi secara independen.
  // Jika satu frame gagal, frame berikutnya tetap dicoba.
  tx100OK = kirimSel1Sampai3();
  delay(CAN_FRAME_GAP_MS);

  tx101OK = kirimSel4Sampai6();
  delay(CAN_FRAME_GAP_MS);

  tx103OK = kirimDataPack();
  delay(CAN_FRAME_GAP_MS);

  tx104OK = kirimShuntINA();
  delay(CAN_FRAME_GAP_MS);

  tx105OK = kirimArusBMSCAN();
  delay(CAN_FRAME_GAP_MS);

  tx106OK = kirimAlarmBMSCAN();
  delay(CAN_FRAME_GAP_MS);

  // Ekstensi mendahului 0x107 agar penerima lama tetap menutup siklus pada frame itu.
  tx108OK = kirimDataPack32();
  delay(CAN_FRAME_GAP_MS);
  tx109OK = kirimAdc(0x109, 0);
  delay(CAN_FRAME_GAP_MS);
  tx10AOK = kirimAdc(0x10A, 3);
  delay(CAN_FRAME_GAP_MS);
  tx102OK = kirimNTCCAN(0x102, 0);
  delay(CAN_FRAME_GAP_MS);
  tx107OK = kirimNTCCAN(0x107, 3);

  // Status siklus hanya ringkasan; tidak menghentikan pengiriman.
  statusCANSiklus =
    tx100OK && tx101OK && tx103OK &&
    tx104OK && tx105OK && tx106OK && tx102OK && tx107OK &&
    tx108OK && tx109OK && tx10AOK;

  nomorUrutCAN++;
}

// CRC16 MODBUS
// ==================================================
uint16_t modbusCRC(
  const uint8_t *data,
  uint8_t length
) {
  uint16_t crc = 0xFFFF;

  for (uint8_t i = 0; i < length; i++) {
    crc ^= data[i];

    for (uint8_t j = 0; j < 8; j++) {
      if (crc & 0x0001) {
        crc = (crc >> 1) ^ 0xA001;
      } else {
        crc >>= 1;
      }
    }
  }

  return crc;
}

// ==================================================
// MEMBACA REGISTER JK BMS MELALUI RS485
// Arduino Mega 2560:
// TX1 = pin 18
// RX1 = pin 19
// ==================================================
// RS485 asynchronous: satu permintaan aktif; CAN tetap berjalan ketika
// BMS tidak merespons. Serial1/baud/register/protokol lama dipertahankan.
uint8_t bmsIndex = 0, bmsLen = 0, bmsTarget = 0;
uint8_t bmsBuf[32];
bool bmsWaiting = false;
uint32_t bmsRequestAt = 0, bmsNextAt = 0;
uint32_t bmsLastOK[3] = {};
const uint16_t bmsReg[3] = {REG_TEGANGAN, REG_ARUS_BMS, REG_STATUS_ALARM};
const uint8_t bmsQty[3] = {JUMLAH_SEL, 2, 2};

void finishBMS(bool ok) {
  if (ok) {
    if (bmsIndex == 0) {
      for (uint8_t i = 0; i < JUMLAH_SEL; i++) {
        uint8_t p = 3 + 2 * i;
        teganganSel[i] = (((uint16_t)bmsBuf[p] << 8) | bmsBuf[p+1]) / 1000.0f;
        if (teganganSel[i] <= 0) ok = false;
      }
    } else {
      uint32_t raw = ((uint32_t)bmsBuf[3] << 24) |
                     ((uint32_t)bmsBuf[4] << 16) |
                     ((uint32_t)bmsBuf[5] << 8) | bmsBuf[6];
      if (bmsIndex == 1) {
        float a = (int32_t)raw / 1000.0f;
        if (!isfinite(a) || fabs(a) > 500.0f) ok = false;
        else arusBMS_A = a;
      } else alarmBMS = raw;
    }
  }
  if (ok) bmsLastOK[bmsIndex] = millis();
  if (bmsIndex == 0) statusTeganganBMS = ok;
  if (bmsIndex == 1) statusArusBMS = ok;
  if (bmsIndex == 2) statusAlarmBMS = ok;
  bmsIndex = (bmsIndex + 1) % 3;
  bmsWaiting = false;
  bmsNextAt = millis() + BMS_GAP_MS;
}

void serviceBMS() {
  uint32_t now = millis();
  if (statusTeganganBMS && now - bmsLastOK[0] >= BMS_STALE_MS) statusTeganganBMS = false;
  if (statusArusBMS && now - bmsLastOK[1] >= BMS_STALE_MS) statusArusBMS = false;
  if (statusAlarmBMS && now - bmsLastOK[2] >= BMS_STALE_MS) statusAlarmBMS = false;

  if (!bmsWaiting) {
    if ((int32_t)(now - bmsNextAt) < 0) return;
    while (Serial1.available()) Serial1.read();
    uint16_t reg = bmsReg[bmsIndex];
    uint8_t req[8] = {BMS_ADDRESS, 0x03, highByte(reg), lowByte(reg),
                      0, bmsQty[bmsIndex], 0, 0};
    uint16_t crc = modbusCRC(req, 6);
    req[6] = lowByte(crc); req[7] = highByte(crc);
    Serial1.write(req, sizeof(req)); Serial1.flush();
    bmsLen = bmsTarget = 0;
    bmsRequestAt = millis();
    bmsWaiting = true;
    return;
  }

  while (Serial1.available()) {
    int ch = Serial1.read();
    if (ch < 0) break;
    if (bmsLen == 0 && ch != BMS_ADDRESS) continue; // cari alamat respons
    if (bmsLen >= sizeof(bmsBuf)) { finishBMS(false); return; }
    bmsBuf[bmsLen++] = (uint8_t)ch;
    if (bmsLen == 2 && bmsBuf[1] != 0x03 && bmsBuf[1] != 0x83) {
      finishBMS(false); return;
    }
    if (bmsLen == 3) {
      if (bmsBuf[1] == 0x83) bmsTarget = 5;
      else {
        if (bmsBuf[2] != bmsQty[bmsIndex] * 2) { finishBMS(false); return; }
        bmsTarget = bmsBuf[2] + 5;
      }
    }
    if (bmsTarget && bmsLen >= bmsTarget) {
      uint16_t crc = modbusCRC(bmsBuf, bmsLen - 2);
      uint16_t rxcrc = bmsBuf[bmsLen-2] | ((uint16_t)bmsBuf[bmsLen-1] << 8);
      finishBMS(crc == rxcrc && bmsBuf[1] == 0x03);
      return;
    }
  }
  if (millis() - bmsRequestAt >= TIMEOUT_MS) finishBMS(false);
}

bool alarmAktif(uint8_t bit) {
  return (alarmBMS & ((uint32_t)1UL << bit)) != 0;
}

// ==================================================
// MEMBACA INA226
// Shunt eksternal: 75 mV / 100 A
// R shunt = 0.00075 ohm
//
// Arus dihitung langsung:
// I = Vshunt / Rshunt
// ==================================================
bool inaRead16(uint8_t reg, uint16_t &value) {
  Wire.beginTransmission(INA_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom((uint8_t)INA_ADDR, (uint8_t)2) != 2) {
    while (Wire.available()) Wire.read();
    return false;
  }
  uint8_t hi = Wire.read();
  uint8_t lo = Wire.read();
  value = ((uint16_t)hi << 8) | lo;
  return true;
}

bool inaWrite16(uint8_t reg, uint16_t value) {
  Wire.beginTransmission(INA_ADDR);
  Wire.write(reg); Wire.write((uint8_t)(value >> 8)); Wire.write((uint8_t)value);
  return Wire.endTransmission() == 0;
}

bool initINA() {
  uint16_t id, die, cfg;
  if (!inaRead16(0xFE, id) || id != 0x5449) return false;
  if (!inaRead16(0xFF, die) || (die & 0xFFF0) != 0x2260) return false;
  // Datasheet: default 0x4127, continuous bus+shunt, 1.1ms tiap ADC.
  if (!inaWrite16(0x00, 0x4127) || !inaRead16(0x00, cfg) || cfg != 0x4127) return false;
  delay(5);
  return true;
}

bool bacaINA226() {
  inaRawOK = false;
  inaRawA = inaCandidateA = NAN;
  if (!statusINA) statusINA = initINA();
  if (!statusINA) return false;
  uint16_t rawBus, rawShunt;
  if (!inaRead16(0x02, rawBus) || !inaRead16(0x01, rawShunt)) {
    statusINA = false;
    return false;
  }
  float teganganBus = rawBus * 0.00125f;
  float teganganShunt_mV = (int16_t)rawShunt * 0.0025f;
  if (teganganBus <= 0.0f || teganganBus > 36.0f) return false;
  packV_V = teganganBus;
  packShunt_mV = teganganShunt_mV;
  // Jika kandidat gagal dalam mode 2, pertahankan pengukuran mentah 0x104/0x108.
  packArus_A = NAN;
  if (!convertINA(teganganShunt_mV, packArus_A)) return false;
  packDaya_W = teganganBus * packArus_A;
  return true;
}

// ==================================================
// HEADER CSV UNTUK EXCEL DATA STREAMER
// ==================================================
void kirimHeaderCSV() {
  Serial.println(
    "Waktu_ms,"
    "BMS_Tegangan_Status,"
    "Sel1_V,Sel2_V,Sel3_V,Sel4_V,Sel5_V,Sel6_V,"
    "TotalSel_V,MinSel_V,MaxSel_V,DeltaSel_V,"
    "BMS_Arus_Status,BMS_Arus_A,BMS_Alarm_Status,"
    "Cell_OVP,Battery_OVP,Cell_UVP,Battery_UVP,"
    "Charge_OCP,Discharge_OCP,Alarm_Bits_Dec,"
    "INA_Status,INA_Bus_V,Pack_Shunt_mV,"
    "Pack_Arus_A,Pack_Daya_W,CAN_Status,"
    "CAN_TX_OK,CAN_TX_FAIL,"
    "CAN_100_OK,CAN_101_OK,CAN_103_OK,"
    "CAN_104_OK,CAN_105_OK,CAN_106_OK,"
    "NTC1_C,NTC2_C,NTC3_C,NTC4_C,NTC5_C,NTC6_C,"
    "NTC_Status,NTC_Valid_Mask,CAN_102_OK,CAN_107_OK"
#if CAN_DIAGNOSTICS
    ",CAN_Init_OK,CAN_SPI_OK,CAN_BusOff_Latched,CAN_Init_Attempts,CANSTAT_Dec,CANCTRL_Dec,CAN_TEC,CAN_REC,CAN_EFLG_Dec,CAN_TXB0CTRL_Dec"
#endif
#if EXTRA_CAL_CSV
    ",INA_Raw_A,INA_Candidate_A,INA_Gain,INA_Zero_A,INA_Mode"
#endif
    ",CAN_108_OK,CAN_109_OK,CAN_10A_OK,INA_Model,INA_Verified"
    ",ADC1,ADC2,ADC3,ADC4,ADC5,ADC6"
    ",ADCmin1,ADCmin2,ADCmin3,ADCmin4,ADCmin5,ADCmin6"
    ",ADCmax1,ADCmax2,ADCmax3,ADCmax4,ADCmax5,ADCmax6"
  );
}

// ==================================================
// MENGIRIM DATA CSV KE EXCEL DATA STREAMER
// ==================================================
void kirimDataCSV(
  bool teganganOK,
  bool arusBMS_OK,
  bool alarmBMS_OK,
  bool inaOK
) {
  float totalV = 0.0f;
  float minimum = 0.0f;
  float maksimum = 0.0f;

  if (teganganOK) {
    minimum = teganganSel[0];
    maksimum = teganganSel[0];

    for (uint8_t i = 0; i < JUMLAH_SEL; i++) {
      totalV += teganganSel[i];

      if (teganganSel[i] < minimum) {
        minimum = teganganSel[i];
      }

      if (teganganSel[i] > maksimum) {
        maksimum = teganganSel[i];
      }
    }
  }

  // Waktu dalam milidetik
  Serial.print(millis());
  Serial.print(",");

  // Status pembacaan BMS
  Serial.print(teganganOK ? "OK" : "ERROR");

  // Tegangan setiap sel
  for (uint8_t i = 0; i < JUMLAH_SEL; i++) {
    Serial.print(",");

    if (teganganOK) {
      Serial.print(teganganSel[i], 3);
    }
  }

  // Total tegangan sel
  Serial.print(",");
  if (teganganOK) {
    Serial.print(totalV, 3);
  }

  // Tegangan sel minimum
  Serial.print(",");
  if (teganganOK) {
    Serial.print(minimum, 3);
  }

  // Tegangan sel maksimum
  Serial.print(",");
  if (teganganOK) {
    Serial.print(maksimum, 3);
  }

  // Selisih tegangan maksimum dan minimum
  Serial.print(",");
  if (teganganOK) {
    Serial.print(maksimum - minimum, 3);
  }

  // Arus dari JK BMS
  Serial.print(",");
  Serial.print(arusBMS_OK ? "OK" : "ERROR");
  Serial.print(",");
  if (arusBMS_OK) Serial.print(arusBMS_A, 3);

  // Status dan bit proteksi JK BMS
  Serial.print(",");
  Serial.print(alarmBMS_OK ? "OK" : "ERROR");

  Serial.print(",");
  if (!alarmBMS_OK) Serial.print("UNKNOWN");
  else Serial.print(alarmAktif(BIT_CELL_OVP) ? "ACTIVE" : "NORMAL");

  Serial.print(",");
  if (!alarmBMS_OK) Serial.print("UNKNOWN");
  else Serial.print(alarmAktif(BIT_BAT_OVP) ? "ACTIVE" : "NORMAL");

  Serial.print(",");
  if (!alarmBMS_OK) Serial.print("UNKNOWN");
  else Serial.print(alarmAktif(BIT_CELL_UVP) ? "ACTIVE" : "NORMAL");

  Serial.print(",");
  if (!alarmBMS_OK) Serial.print("UNKNOWN");
  else Serial.print(alarmAktif(BIT_BAT_UVP) ? "ACTIVE" : "NORMAL");

  Serial.print(",");
  if (!alarmBMS_OK) Serial.print("UNKNOWN");
  else Serial.print(alarmAktif(BIT_CHARGE_OCP) ? "ACTIVE" : "NORMAL");

  Serial.print(",");
  if (!alarmBMS_OK) Serial.print("UNKNOWN");
  else Serial.print(alarmAktif(BIT_DISCHARGE_OCP) ? "ACTIVE" : "NORMAL");

  Serial.print(",");
  if (alarmBMS_OK) Serial.print((unsigned long)alarmBMS);

  // Status INA226
  Serial.print(",");
  Serial.print(inaOK ? "OK" : "ERROR");

  // Tegangan bus INA226 dalam volt
  Serial.print(",");
  if (inaRawOK) {
    Serial.print(packV_V, 3);
  }

  // Tegangan shunt dalam mV
  Serial.print(",");
  if (inaRawOK) {
    Serial.print(packShunt_mV, 4);
  }

  // Arus pack dalam ampere
  Serial.print(",");
  if (inaOK) {
    Serial.print(packArus_A, 3);
  }

  // Daya pack dalam watt
  Serial.print(",");
  if (inaOK) {
    Serial.print(packDaya_W, 3);
  }

  Serial.print(",");
  Serial.print(statusCANSiklus ? "OK" : "ERROR");

  // Counter kumulatif keberhasilan dan kegagalan pengiriman CAN.
  Serial.print(",");
  Serial.print(totalCANTxOK);

  Serial.print(",");
  Serial.print(totalCANTxFail);

  Serial.print(",");
  Serial.print(tx100OK ? 1 : 0);

  Serial.print(",");
  Serial.print(tx101OK ? 1 : 0);

  Serial.print(",");
  Serial.print(tx103OK ? 1 : 0);

  Serial.print(",");
  Serial.print(tx104OK ? 1 : 0);

  Serial.print(",");
  Serial.print(tx105OK ? 1 : 0);

  Serial.print(",");
  Serial.print(tx106OK ? 1 : 0);

  // Data NTC pada baris CSV yang sama dengan data elektris.
  // Kanal invalid dibiarkan kosong agar tidak tercatat sebagai 0 C.
  uint8_t ntcMask = 0;
  for (uint8_t i = 0; i < JUMLAH_NTC; i++) {
    Serial.print(",");
    if (ntcValid[i]) {
      Serial.print(temperature[i], 2);
      ntcMask |= (uint8_t)(1U << i);
    }
  }
  Serial.print(",");
  Serial.print(semuaNTCValid() ? "OK" : "ERROR");
  Serial.print(",");
  Serial.print(ntcMask);
  Serial.print(",");
  Serial.print(tx102OK ? 1 : 0);
  Serial.print(",");
  Serial.print(tx107OK ? 1 : 0);
#if CAN_DIAGNOSTICS
  Serial.print(','); Serial.print(statusCAN ? 1 : 0);
  Serial.print(','); Serial.print(canSPIReadback ? 1 : 0);
  Serial.print(','); Serial.print(canBusOffLatched ? 1 : 0);
  Serial.print(','); Serial.print(totalCANInitAttempt);
  Serial.print(','); Serial.print(canStatDiag);
  Serial.print(','); Serial.print(canCtrlDiag);
  // Jika SPI invalid, register diagnostik kosong (bukan nilai 0 yang palsu).
  Serial.print(','); if (canSPIReadback) Serial.print(canTEC);
  Serial.print(','); if (canSPIReadback) Serial.print(canREC);
  Serial.print(','); if (canSPIReadback) Serial.print(canEFLG);
  Serial.print(','); if (canSPIReadback) Serial.print(canTXCTRL);
#endif
#if EXTRA_CAL_CSV
  Serial.print(','); if (inaRawOK) Serial.print(inaRawA, 5);
  Serial.print(','); if (inaRawOK && isfinite(inaCandidateA)) Serial.print(inaCandidateA, 5);
  Serial.print(','); Serial.print(INA_GAIN, 6);
  Serial.print(','); Serial.print(INA_ZERO_A, 7);
  Serial.print(','); Serial.print(INA_CAL_MODE);
#endif
  Serial.print(','); Serial.print(tx108OK);
  Serial.print(','); Serial.print(tx109OK);
  Serial.print(','); Serial.print(tx10AOK);
  Serial.print(','); Serial.print(F(MODEL_VERSION));
  Serial.print(','); Serial.print(MODEL_VERIFIED && inModelRange(inaCandidateA));
  for (uint8_t i=0; i<JUMLAH_NTC; ++i) { Serial.print(','); Serial.print(ntcAdc[i]); }
  for (uint8_t i=0; i<JUMLAH_NTC; ++i) { Serial.print(','); Serial.print(adcLow[i]); }
  for (uint8_t i=0; i<JUMLAH_NTC; ++i) { Serial.print(','); Serial.print(adcHigh[i]); }
  Serial.println();
}

// ==================================================
// SETUP
// ==================================================
void setup() {
  // USB Serial untuk Excel Data Streamer
  Serial.begin(BAUD_EXCEL);

  // Serial1 untuk komunikasi JK BMS via RS485
  Serial1.begin(BAUD_BMS);

  // Enam kanal ADC untuk sensor NTC.
  analogReference(DEFAULT);
  for (uint8_t i = 0; i < JUMLAH_NTC; i++) {
    pinMode(NTC_PIN[i], INPUT);
  }

  // I2C untuk INA226
  Wire.begin();
  Wire.setClock(100000);

#if defined(WIRE_HAS_TIMEOUT)
  Wire.setWireTimeout(25000, true);
#endif
  // Stabilkan perangkat dan beri waktu receiver masuk normal mode.
  delay(2000);
  serviceCANHealth();
  statusINA = initINA();

  // Header CSV dikirim sebelum baris data.
  kirimHeaderCSV();
}

// ==================================================
// LOOP UTAMA
// ==================================================
void loop() {
  serviceBMS();

  if (millis() - lastCANCycle >= CAN_PERIOD_MS) {
    lastCANCycle = millis();

    // Aplikasi hanya membaca snapshot cache RS485; tidak menunggu timeout BMS.
    serviceCANHealth();
    statusINAData = bacaINA226();
    bacaNTC();
    kirimSemuaDataCAN();
    if (statusCAN) {
      if (!checkCANRegisters()) statusCAN = false;
    }
    kirimDataCSV(statusTeganganBMS, statusArusBMS,
                 statusAlarmBMS, statusINAData);
  }

  serviceBMS();
}
