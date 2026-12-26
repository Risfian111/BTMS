/*
 BTMS ESP32-S3 REV8, berdasarkan lampiran REV7.
 Nextion 800x480 UART0 RX44 TX43 9600. USB CDC 115200.
 Layout HMI Battery 5inch, home=0, suhu=1, current=2, voltage=3.
 AC01 dan AC02 memakai snapshot yang sama dengan MQTT. HMI menampilkan
 magnitudo. Tanda asli tetap tersimpan dalam telemetri.
 Konfigurasi lokal di secrets.h. Hanya monitoring.
*/
#define CURRENT_PAGE_ID 2
#include <Arduino.h>
#if !defined(ARDUINO_USB_CDC_ON_BOOT) || !ARDUINO_USB_CDC_ON_BOOT
#error "Enable USB CDC On Boot in Arduino IDE; UART0 is reserved for Nextion GPIO43/44."
#endif
#include <stdio.h>
#include <string.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>

#include "measurement.h"
#if __has_include("secrets.h")
#include "secrets.h"
#else
#include "secrets.example.h"
#endif
#if MQTT_TLS
#include <WiFiClientSecure.h>
#endif

// =====================================================
// 2. PIN MCP2515 ESP32-S3
// =====================================================
// Pin sesuai PCB aktual, bukan mapping SPI versi lama.
#define CAN_CS       10
#define CAN_MISO     11 // SO
#define CAN_MOSI     12 // SI
#define CAN_SCK      13
#define CAN_INT      14 // polling, tidak memakai interrupt
#define CAN_DEBUG_RAW 0
#define NEXTION_DEBUG 0

// Frame standar 11 bit; extended/RTR dibuang oleh driver.
const uint32_t CAN_RETRY_MS = 2000;
bool canReady = false;
bool canSPIValid = false;
uint32_t canLastInit = 0, canInitAttempts = 0, lastCANReport = 0;
uint32_t rawRxCount = 0, rejectedRxCount = 0, rxOverflowEvents = 0;
uint32_t canIdCount[11] = {};

#if MQTT_TLS
WiFiClientSecure wifiClient;
#else
WiFiClient wifiClient;
#endif
PubSubClient mqtt(wifiClient);

// =====================================================
// NEXTION: UART0, PCB J3; Serial (debug) uses native USB CDC.
// =====================================================
#define NEXTION_RX 44   // J3 pad 2: Nextion TX -> ESP32 RX0
#define NEXTION_TX 43   // J3 pad 3: ESP32 TX0 -> Nextion RX
#define NEXTION_BAUD 9600
HardwareSerial &Nextion = Serial0;

const uint32_t CAN_TIMEOUT_MS = 5000;
const uint32_t WIFI_RETRY_INTERVAL = 10000;
const uint32_t MQTT_RETRY_INTERVAL = 5000;

// CAN tetap centi-C; semua Xfloat HMI asli vvs1=2.
// -99.99 adalah penanda INVALID, bukan hasil pengukuran.
const int32_t HMI_INVALID = -9999; // -99.99; sentinel, bukan pengukuran
const char* const VOLTAGE_HMI[6] = {
  "page_voltage.voltage01", "page_voltage.voltage02", "page_voltage.voltage03",
  "page_voltage.voltage04", "page_voltage.voltage05", "page_voltage.voltage06"
};
const char* const NTC_HMI[6] = {
  "page_temp.temp01", "page_temp.temp02", "page_temp.temp03",
  "page_temp.temp04", "page_temp.temp05", "page_temp.temp06"
};

Telemetry pending = {}, displayData = {};
bool haveSequence = false, snapshotQueued = false, canConnected = false;
uint32_t lastCanReceived = 0, totalCanFrames = 0;
uint32_t lastHmiField = 0;
bool hmiFieldStarted = false;
uint8_t hmiFieldIndex = 0;
const uint32_t CYCLE_TIMEOUT_MS = 700;

// Satu slot agar koneksi broker tidak menghambat pemrosesan CAN/HMI.
QueueHandle_t telemetryQueue = nullptr;

// =====================================================
uint8_t spiByte(uint8_t out) {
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

void command(uint8_t cmd) {
  digitalWrite(CAN_CS, LOW);
  spiByte(cmd);
  digitalWrite(CAN_CS, HIGH);
}

uint8_t readReg(uint8_t reg) {
  digitalWrite(CAN_CS, LOW);
  spiByte(0x03);
  spiByte(reg);
  uint8_t result = spiByte(0);
  digitalWrite(CAN_CS, HIGH);
  return result;
}

void writeReg(uint8_t reg, uint8_t value) {
  digitalWrite(CAN_CS, LOW);
  spiByte(0x02);
  spiByte(reg);
  spiByte(value);
  digitalWrite(CAN_CS, HIGH);
}

void printHex(uint8_t value) {
  if (value < 16) Serial.print('0');
  Serial.print(value, HEX);
}

void showReg(const char* name, uint8_t reg) {
  Serial.print(name); Serial.print("=0x");
  printHex(readReg(reg)); Serial.print(' ');
}

bool waitMode(uint8_t mode) {
  unsigned long begin = millis();
  do {
    if ((readReg(0x0E) & 0xE0) == mode) return true;
  } while (millis() - begin < 100);
  return false;
}

// Sama dengan konfigurasi pada sketch SoftSPI receiver yang lulus pengujian.
bool verifyCANSPI() {
  canSPIValid = readReg(0x2A) == 0x00 &&
                readReg(0x29) == 0xB1 &&
                (readReg(0x28) & 0xC7) == 0x05;
  return canSPIValid;
}

bool initCAN() {
  digitalWrite(CAN_CS, HIGH); pinMode(CAN_CS, OUTPUT);
  digitalWrite(CAN_SCK, LOW); pinMode(CAN_SCK, OUTPUT);
  digitalWrite(CAN_MOSI, LOW); pinMode(CAN_MOSI, OUTPUT);
  pinMode(CAN_MISO, INPUT);
  pinMode(CAN_INT, INPUT);
  canSPIValid = false;
  command(0xC0);
  delay(20);
  showReg("CANSTAT", 0x0E); showReg("CANCTRL", 0x0F); Serial.println();
  if (!waitMode(0x80)) { Serial.println("[CAN] FAIL RESET/CONFIG"); return false; }
  writeReg(0x2A, 0x03);
  if (readReg(0x2A) != 0x03) { Serial.println("[CAN] FAIL SPI WRITE/READ"); return false; }
  writeReg(0x2A, 0x00); writeReg(0x29, 0xB1); writeReg(0x28, 0x05);
  if (!verifyCANSPI()) { Serial.println("[CAN] FAIL BITRATE REGISTER"); return false; }
  writeReg(0x60, 0x64); // RXB0 accept all + rollover
  writeReg(0x70, 0x60); // RXB1 accept all
  writeReg(0x2B, 0x00);
  writeReg(0x2C, 0x00);
  writeReg(0x0F, 0x00); // normal mode, ACK aktif
  return waitMode(0x00) && ((readReg(0x0F) & 0xE0) == 0) && verifyCANSPI();
}

void modifyReg(uint8_t reg, uint8_t mask, uint8_t value) {
  digitalWrite(CAN_CS, LOW);
  spiByte(0x05); spiByte(reg); spiByte(mask); spiByte(value);
  digitalWrite(CAN_CS, HIGH);
}

// Baca dan kosongkan satu buffer. Return true bila ada buffer yang diproses,
// walau frame tidak diterima oleh decoder aplikasi.
bool readCANFrame(CanFrame& frame, bool& accepted) {
  accepted = false;
  uint8_t flags = readReg(0x2C);
  if (!(flags & 0x03)) return false;
  uint8_t flag = (flags & 0x01) ? 0x01 : 0x02;
  uint8_t base = (flag == 0x01) ? 0x60 : 0x70;
  uint8_t sidh = readReg(base + 1);
  uint8_t sidl = readReg(base + 2);
  frame.can_id = ((uint16_t)sidh << 3) | (sidl >> 5);
  frame.can_dlc = readReg(base + 5) & 0x0F;
  for (uint8_t i=0; i<frame.can_dlc && i<8; i++) frame.data[i]=readReg(base + 6 + i);
  bool standard = !(sidl & 0x08);
  bool remote = readReg(base) & 0x08;
  modifyReg(0x2C, flag, 0);
  rawRxCount++;
  accepted = standard && !remote && frame.can_dlc == 8 &&
             frame.can_id >= 0x100 && frame.can_id <= 0x10A;
  if (!accepted) rejectedRxCount++;
  return true;
}

void deliver(const Telemetry &sample) {
  displayData = sample;
  if (telemetryQueue != nullptr) xQueueOverwrite(telemetryQueue, &sample);
}

void invalidateCANData(bool known, bool busOff) {
  // Satu pesan diagnostik setelah kehilangan data, tanpa membuat seq baru.
  if (canConnected && haveSequence) {
    Telemetry fault = {};
    fault.timestampMs = millis();
    fault.seq = pending.seq;
    fault.busOffKnown = known;
    fault.busOff = busOff;
    deliver(fault);
  }
  canConnected = false;
  haveSequence = false;
  snapshotQueued = false;
}

void serviceCANHealth() {
  uint32_t now = millis();
  if (canReady && now - lastCANReport >= 1000) {
    if (!verifyCANSPI() || (readReg(0x0E) & 0xE0) != 0 ||
        (readReg(0x0F) & 0xE0) != 0) {
      canReady = false; invalidateCANData(false, false);
      Serial.println("[CAN] SPI/MODE LOST; retry after cooldown");
    }
  }
  if (!canReady && (canInitAttempts == 0 || now - canLastInit >= CAN_RETRY_MS)) {
    canLastInit = now;
    canInitAttempts++;
    canReady = initCAN();
    Serial.printf("[CAN] %s - SoftSPI 250 kbps, 8 MHz | attempts=%lu\n",
                  canReady ? "READY" : "INIT FAILED", (unsigned long)canInitAttempts);
  }
  if (millis() - lastCANReport >= 1000) {
    lastCANReport = millis();
    if (canReady && canSPIValid) {
      if (!canConnected) Serial.println("[CAN] NO RX: cek pengirim, CANH/L, terminasi dan kristal 8 MHz");
      uint8_t eflg = readReg(0x2D);
      if (eflg & 0x20) {
        invalidateCANData(true, true);
        Serial.println("[CAN] EFLG TXBO");
      }
      if (eflg & 0xC0) {
        rxOverflowEvents++;
        modifyReg(0x2D, 0xC0, 0);
      }
      Serial.printf("[CAN] RX=%lu accepted=%lu rejected=%lu TEC=%u REC=%u EFLG=0x%02X mask=0x%02X overflow=%lu\n",
        (unsigned long)rawRxCount, (unsigned long)totalCanFrames,
        (unsigned long)rejectedRxCount, readReg(0x1C), readReg(0x1D),
        eflg, pending.rxMask, (unsigned long)rxOverflowEvents);
    } else {
      Serial.printf("[CAN] NOT READY SPI=%u attempts=%lu\n", canSPIValid,
                    (unsigned long)canInitAttempts);
    }
  }
}

// Siklus tidak lengkap tetap disiarkan dengan flag dan nilai null.
void closeCycle() {
  if (!haveSequence || snapshotQueued || !pending.rxMask) return;
  const uint8_t eflg = readReg(0x2D);
  if (eflg == 0xFF || (eflg & 0x20)) {
    invalidateCANData(eflg != 0xFF, eflg != 0xFF);
    return;
  }
  pending.connected = true;
  pending.busOffKnown = true;
  finalizeMeasurement(pending);
  deliver(pending);
  snapshotQueued = true;
}

void processCAN(const CanFrame& frame) {
  const uint16_t id = frame.can_id;
  const uint8_t seq = frame.data[sequenceIndex(id)];
  const uint32_t now = millis();
  if (haveSequence && seq != pending.seq) {
    const uint8_t delta = uint8_t(seq - pending.seq);
    if (delta > 127 && now - pending.timestampMs < CYCLE_TIMEOUT_MS) {
      rejectedRxCount++;
      return;
    }
    closeCycle();
  }
  if (!haveSequence || seq != pending.seq) {
    pending = Telemetry{};
    pending.seq = seq;
    pending.timestampMs = now;
    haveSequence = true;
    snapshotQueued = false;
  }
  if (snapshotQueued || !decodeFrame(pending, frame)) {
    rejectedRxCount++;
    return;
  }
  lastCanReceived = now;
  canConnected = true;
  totalCanFrames++;
  canIdCount[id - 0x100]++;
#if CAN_DEBUG_RAW
  Serial.printf("[CAN RX] ID=0x%03X seq=%u mask=0x%03X\n", id, seq, pending.rxMask);
#endif
  if ((pending.rxMask & LEGACY_MASK) == LEGACY_MASK) closeCycle();
}

// =====================================================
// NEXTION HMI - UART ASCII + FF FF FF
// =====================================================
void nextionCommand(const char* cmd) {
  Nextion.print(cmd);
  const uint8_t endBytes[] = {0xFF, 0xFF, 0xFF};
  Nextion.write(endBytes, sizeof(endBytes));
}

void nextionSetVal(const char* object, int32_t value) {
  char cmd[64];
  snprintf(cmd, sizeof(cmd), "%s.val=%ld", object, (long)value);
  nextionCommand(cmd);
#if NEXTION_DEBUG
  Serial.printf("[HMI TX] %s\n", cmd);
#endif
}

// Pembulatan bilangan signed ke resolusi tampilan; tie menjauh dari nol.
int32_t roundDivide(int32_t value, int32_t divisor) {
  return value >= 0 ? (value + divisor / 2) / divisor
                    : (value - divisor / 2) / divisor;
}

// Page tracking. No page change is commanded by ESP32.
uint8_t screenId=255, paintStep=0;
uint32_t pageSeen=0, pagePoll=0, lastPair=0, lastLayout=0;
bool waitingPage=false;
void trackPage(uint8_t id) {
  if (id != screenId) { paintStep=0; hmiFieldIndex=0; }
  screenId=id;
  pageSeen=millis();
  waitingPage=false;
}

void drawAmp(bool jk, int32_t ca) {
  char value[20]="--",cmd[98];
  if (ca>=0) snprintf(value,sizeof(value),"%ld.%02ld",(long)(ca/100),(long)(ca%100));
  snprintf(cmd,sizeof(cmd),"xstr %d,269,342,114,%d,4391,65535,1,1,1,\"%s\"",
           jk?417:41,ca<0?0:1,value);
  nextionCommand(cmd);
  Serial.printf("[LCD] %s %s A\n",jk?"JK":(INA_CAL_MODE?"INA EST":"INA RAW"),value);
}

void paintCurrent(uint32_t now) {
  // 9600 baud: kirim satu perintah tiap slot. Jaga area navigasi y<=156.
  static int32_t second=-1;
  if (paintStep>=7 && now-lastLayout>=4000) paintStep=1;
  if (paintStep>=7 && now-lastPair<650) return;
  switch(paintStep) {
    case 0: nextionCommand("fill 0,170,800,310,59263"); break;
    case 1:
      nextionCommand(INA_CAL_MODE == 0
        ? "xstr 41,205,342,64,0,65535,8658,1,1,1,\"AC01 INA226 RAW\""
        : "xstr 41,205,342,64,0,65535,8658,1,1,1,\"AC01 INA226 EST\"");
      lastLayout=now;break;
    case 2: nextionCommand("xstr 417,205,342,64,0,65535,8658,1,1,1,\"AC02 JK BMS\"");break;
    case 3: nextionCommand("xstr 41,383,342,55,0,8658,65535,1,1,1,\"AMPERE\"");break;
    case 4: nextionCommand("xstr 417,383,342,55,0,8658,65535,1,1,1,\"AMPERE\"");break;
    case 6: drawAmp(true,displayData.connected?second:-1);paintStep=7;return;
    default:
      lastPair=now;
      second=displayCentiAmp(displayData,true);
      drawAmp(false,displayCentiAmp(displayData,false));paintStep=6;return;
  }
  ++paintStep;
}

void updateNextion() {
  const uint32_t now = millis();
  if (displayData.connected && now - displayData.timestampMs >= CAN_TIMEOUT_MS) {
    displayData = Telemetry{};
  }
  if (screenId!=255 && now-pageSeen>900) trackPage(255);
  if (hmiFieldStarted && now-lastHmiField<(screenId==CURRENT_PAGE_ID?85U:55U)) return;
  if (Nextion.availableForWrite()<100) return;
  hmiFieldStarted=true; lastHmiField=now;
  if (now-pagePoll>=255) {
    pagePoll=now; waitingPage=true; nextionCommand("sendme"); return;
  }
  if (screenId==CURRENT_PAGE_ID) {
    if (!waitingPage) paintCurrent(now);
    return;
  }
  uint8_t i = hmiFieldIndex % 6;
  if (hmiFieldIndex < 6) {
    bool valid = displayData.connected && (displayData.ntcMask & (1U << i));
    nextionSetVal(NTC_HMI[i], valid ? displayData.temperatureCenti[i] : HMI_INVALID);
  } else if (hmiFieldIndex < 12) {
    // mV -> centi-V, mis. 3317 mV -> 332 -> 3.32 V.
    bool valid = displayData.connected && (displayData.cellMask & (1U << i));
    nextionSetVal(VOLTAGE_HMI[i], valid ? roundDivide(displayData.cellMv[i], 10) : HMI_INVALID);
  }
  hmiFieldIndex = (hmiFieldIndex + 1) % 12;

}

// =====================================================
// MQTT JSON - NAMA FIELD LAMA TETAP DIPERTAHANKAN
// =====================================================
constexpr size_t MQTT_BUFFER_BYTES = 4096;
constexpr size_t JSON_BUFFER_BYTES = 3072;
static_assert(MQTT_MAX_HEADER_SIZE + 2 + sizeof(MQTT_TOPIC) + JSON_BUFFER_BYTES
  <= MQTT_BUFFER_BYTES, "Periksa panjang topik MQTT");

void publishTelemetry(const Telemetry& t) {
  if (!mqtt.connected() || millis() - t.timestampMs >= CAN_TIMEOUT_MS) return;
  JsonDocument doc;
  doc["schema_version"] = 2;
  doc["device_id"] = "BTMS_ESP32S3";
  doc["firmware_version"] = GATEWAY_VERSION;
  doc["seq"] = t.seq;
  doc["source"] = "esp32_can";
  doc["uptime_ms"] = t.timestampMs;
  doc["measurement_timestamp"] = nullptr; // Tanpa jam UTC tervalidasi
  doc["can_connected"] = t.connected;
  if (t.busOffKnown) doc["can_bus_off"] = t.busOff;
  else doc["can_bus_off"] = nullptr;
  doc["can_rx_mask"] = t.rxMask;
  doc["can_current_out_of_range"] = t.overflow;
  doc["current_sign_convention"] = "INA_POSITIVE_BMS_NEGATIVE";
  doc["calibration_mode"] = MODEL_NAME;
  doc["calibration_gain"] = INA_GAIN;
  doc["calibration_offset_a"] = INA_ZERO_A;
  doc["calibration_version"] = MODEL_VERSION;
  const bool inRange = t.estimateValid && inModelRange(t.estimateA);
  doc["calibration_verified"] = MODEL_VERIFIED && inRange;
  doc["calibration_status"] = !t.connected ? "STALE" :
    INA_CAL_MODE == 0 ? "DISABLED" : !t.estimateValid ? "INVALID" :
    !inRange ? "OUT_OF_CALIBRATION_RANGE" : MODEL_VERIFIED ? "VERIFIED" : "UNVERIFIED";
  doc["calibration_source"] = !t.estimateValid ? "UNKNOWN" :
    (t.validInaShunt ? "SHUNT_MV" : "RAW_A");

  auto number = [&](const char* field, bool ok, float value) {
    if (ok && isfinite(value)) doc[field] = value;
    else doc[field] = nullptr;
  };
  doc["ina_pack_valid"] = t.validInaPack;
  doc["pack_voltage_valid"] = t.validVoltage;
  doc["ina_shunt_valid"] = t.validInaShunt;
  doc["ina_valid"] = t.validInaPack && t.validInaShunt;
  doc["ina_raw_valid"] = t.rawValid;
  doc["ina_compensated_valid"] = t.estimateValid;
  doc["pack_current_kind"] = !t.wideValid ? "UNKNOWN" : (t.megaMode == 2 ? "COMPENSATED" : "RAW");
  doc["ina_raw_source"] = t.wideValid ? "CAN_108" : (t.validInaShunt ? "SHUNT_MV" : "UNKNOWN");
  number("pack_voltage_v", t.validVoltage, t.packVoltageV);
  number("pack_current_a", t.validInaPack, t.packCurrentA);
  number("pack_power_w", t.validInaPack, t.packPowerW);
  number("shunt_voltage_mv", t.validInaShunt, t.shuntVoltageMv);
  number("ina_current_raw_a", t.rawValid, t.rawA);
  number("ina_current_compensated_a", t.estimateValid, t.estimateA);
  number("ina_power_raw_w", t.rawValid && t.validVoltage, t.rawA * t.packVoltageV);
  number("ina_power_compensated_w", t.estimateValid && t.validVoltage, t.estimateA * t.packVoltageV);
  number("bms_current_a", t.validBmsCurrent, t.bmsMa / 1000.0f);
  doc["bms_current_valid"] = t.validBmsCurrent;
  if (t.validAlarm) doc["alarm_bits"] = t.alarmBits;
  else doc["alarm_bits"] = nullptr;
  doc["alarm_valid"] = t.validAlarm;

  JsonArray cells = doc["cell_voltages"].to<JsonArray>();
  JsonArray ntc = doc["temperatures_c"].to<JsonArray>();
  JsonArray ntcValid = doc["temperature_valid"].to<JsonArray>();
  JsonArray adc = doc["ntc_adc_raw"].to<JsonArray>();
  uint32_t totalMv = 0;
  for (uint8_t i = 0; i < 6; i++) {
    const uint8_t bitMask = 1U << i;
    if (t.cellMask & bitMask) {
      cells.add(t.cellMv[i] / 1000.0f);
      totalMv += t.cellMv[i];
    } else cells.add(nullptr);
    const bool valid = (t.ntcMask & bitMask) != 0;
    if (valid) ntc.add(t.temperatureCenti[i] / 100.0f);
    else ntc.add(nullptr);
    ntcValid.add(valid);
    if (t.adcMask & bitMask) adc.add(t.adc[i]);
    else adc.add(nullptr);
  }
  number("total_cell_voltage", t.cellMask == 0x3F, totalMv / 1000.0f);
  doc["cell_voltage_valid"] = t.cellMask == 0x3F;
  doc["cell_voltage_valid_mask"] = t.cellMask;
  doc["ntc_valid_mask"] = t.ntcMask;
  doc["ntc_valid"] = t.ntcMask == 0x3F;
  doc["ntc_adc_rail_low_mask"] = t.railLow;
  doc["ntc_adc_rail_high_mask"] = t.railHigh;

  // Buffer milik task jaringan saja. Batasi dokumen dan paket termasuk topik.
  static char jsonBuffer[JSON_BUFFER_BYTES];
  const size_t size = measureJson(doc);
  if (doc.overflowed() || size >= sizeof(jsonBuffer) ||
      size + MQTT_MAX_HEADER_SIZE + 2 + strlen(MQTT_TOPIC) > mqtt.getBufferSize()) {
    Serial.println("[JSON] ukuran buffer tidak cukup");
    return;
  }
  const size_t length = serializeJson(doc, jsonBuffer, sizeof(jsonBuffer));
  if (!length || length != size) return;
  if (!mqtt.publish(MQTT_TOPIC, (const uint8_t*)jsonBuffer, (unsigned int)length))
    Serial.printf("[MQTT] Publish gagal state=%d\n", mqtt.state());
}

// =====================================================
// TASK WIFI/MQTT TERPISAH - tidak menahan pembacaan CAN/HMI
// =====================================================
void networkTask(void* parameter) {
  (void)parameter;
  if (strlen(WIFI_SSID) == 0 || !mqtt.setBufferSize(MQTT_BUFFER_BYTES)) {
    Serial.println("[MQTT] Periksa secrets.h dan buffer jaringan. CAN/HMI tetap aktif.");
    vTaskDelete(nullptr);
    return;
  }
#if MQTT_TLS
  if (strlen(MQTT_ROOT_CA) == 0) {
    Serial.println("[TLS] CA broker diperlukan.");
    vTaskDelete(nullptr);
    return;
  }
  wifiClient.setCACert(MQTT_ROOT_CA);
#else
  if (strlen(MQTT_USERNAME) || strlen(MQTT_PASSWORD)) {
    Serial.println("[MQTT] Aktifkan TLS untuk autentikasi broker.");
    vTaskDelete(nullptr);
    return;
  }
#endif
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  mqtt.setServer(MQTT_SERVER, MQTT_PORT);
  mqtt.setKeepAlive(30);
  mqtt.setSocketTimeout(5);

  uint32_t lastWifiAttempt = millis();
  uint32_t lastMqttAttempt = millis() - MQTT_RETRY_INTERVAL;
  bool wifiWasConnected = false;

  for (;;) {
    uint32_t now = millis();

    if (WiFi.status() == WL_CONNECTED) {
      if (!wifiWasConnected) {
        Serial.println("[WIFI] CONNECTED");
        wifiWasConnected = true;
        lastMqttAttempt = now - MQTT_RETRY_INTERVAL;
      }
      if (!mqtt.connected() && now - lastMqttAttempt >= MQTT_RETRY_INTERVAL) {
        lastMqttAttempt = now;
        const bool connected = strlen(MQTT_USERNAME)
            ? mqtt.connect(MQTT_CLIENT_ID, MQTT_USERNAME, MQTT_PASSWORD)
            : mqtt.connect(MQTT_CLIENT_ID);
        if (connected) Serial.println("[MQTT] CONNECTED");
        else Serial.printf("[MQTT] FAILED state=%d\n", mqtt.state());
      }
      if (mqtt.connected()) {
        mqtt.loop();
        Telemetry t;
        if (xQueueReceive(telemetryQueue, &t, 0) == pdTRUE) publishTelemetry(t);
      }
    } else {
      if (wifiWasConnected) {
        wifiWasConnected = false;
        if (mqtt.connected()) mqtt.disconnect();
      }
      if (now - lastWifiAttempt >= WIFI_RETRY_INTERVAL) {
        lastWifiAttempt = now;
        WiFi.disconnect();
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
      }
    }
    vTaskDelay(pdMS_TO_TICKS(20));
  }
}

// =====================================================
// NEXTION RX parser: kumpulkan satu frame sampai FF FF FF lintas loop.
void serviceNextionReply() {
  static uint8_t buf[96];
  static uint8_t len = 0, ffCount = 0;
  static uint32_t lastByte = 0;
  if (len && millis() - lastByte > 250) {
#if NEXTION_DEBUG
    Serial.print("[HMI RX INCOMPLETE] ");
    for(uint8_t i=0;i<len;i++) { printHex(buf[i]); Serial.print(' '); }
    Serial.println();
#endif
    len = ffCount = 0;
  }
  for (uint8_t n=0; n<64 && Nextion.available(); n++) {
    uint8_t b = (uint8_t)Nextion.read();
    lastByte = millis();
    if (len >= sizeof(buf)) { len=ffCount=0; }
    buf[len++] = b;
    ffCount = (b == 0xFF) ? ffCount+1 : 0;
    if (ffCount < 3) continue;
    if (len==5 && buf[0]==0x66) trackPage(buf[1]);
    if (len==7 && buf[0]==0x65 && buf[3]==0) trackPage(255);
#if NEXTION_DEBUG
    Serial.print("[HMI RX] ");
    for (uint8_t i=0;i<len;i++) { printHex(buf[i]); Serial.print(' '); }
    if (len == 4 && buf[0] == 0x01) Serial.print(" | COMMAND OK");
    else if (len == 4 && buf[0] == 0x1A) Serial.print(" | INVALID VARIABLE");
    else if (len == 4 && buf[0] == 0x03) Serial.print(" | INVALID PAGE");
    else if (len == 4 && buf[0] == 0x00) Serial.print(" | INVALID COMMAND");
    else if (len == 5 && buf[0] == 0x66) Serial.printf(" | PAGE ID=%u", buf[1]);
    Serial.println();
#endif
    len = ffCount = 0;
  }
}

// =====================================================
// SETUP
// =====================================================
void setup() {
  Serial.begin(115200);
  Nextion.setTxBufferSize(512);
  Nextion.begin(NEXTION_BAUD, SERIAL_8N1, NEXTION_RX, NEXTION_TX);

  delay(1000);
  Serial.printf("[CAN PIN] CS=%d MISO=%d MOSI=%d SCK=%d INT=%d\n", CAN_CS,CAN_MISO,CAN_MOSI,CAN_SCK,CAN_INT);
  serviceCANHealth(); // gagal init tidak membekukan HMI atau WiFi
#if NEXTION_DEBUG
  nextionCommand(""); // terminator untuk membersihkan command sisa boot
  nextionCommand("bkcmd=3"); // status sukses + gagal
  nextionCommand("sendme"); // minta page ID saat ini
#else
  nextionCommand("bkcmd=0");
#endif

  telemetryQueue = xQueueCreate(1, sizeof(Telemetry));
  if (telemetryQueue == nullptr ||
      xTaskCreate(networkTask, "BTMS_MQTT", 12288, nullptr, 1, nullptr) != pdPASS) {
    Serial.println("[MQTT] TASK/QUEUE FAILED - CAN dan HMI tetap berjalan.");
  }
  Serial.println("[HMI] UART0 TX=43 RX=44 READY 9600; debug via USB CDC");
  updateNextion();
}

// =====================================================
// LOOP UTAMA: CAN + HMI, tidak menunggu WiFi/MQTT
// =====================================================
void loop() {
  serviceCANHealth();
  if (canReady) {
    CanFrame frame{};
    bool accepted = false;
    // Batasi burst supaya UART/timeout tetap dilayani bila bus ramai.
    for (uint8_t i = 0; i < 32 && readCANFrame(frame, accepted); i++) {
      if (accepted) processCAN(frame);
    }
  }

  uint32_t now = millis();
  if (haveSequence && !snapshotQueued && now - pending.timestampMs >= CYCLE_TIMEOUT_MS) closeCycle();
  if (canConnected && now - lastCanReceived >= CAN_TIMEOUT_MS) {
    invalidateCANData(false, false);
    Serial.println("[CAN] TIMEOUT 5 detik");
  }
  serviceNextionReply();
  updateNextion();
  delay(1);
}
