#pragma once
#include <stdint.h>
#include "btms_config.h"

// Seluruh nilai disertai validitas. Inisialisasi {} saja tidak membuat
// pembacaan sah. Tidak ada cache antar-sequence di dalam struktur ini.
struct CanFrame {
  uint16_t can_id;
  uint8_t can_dlc;
  uint8_t data[8];
};

struct Telemetry {
  uint8_t seq;
  uint16_t rxMask;
  uint32_t timestampMs;
  bool connected, busOffKnown, busOff;
  uint16_t cellMv[6], adc[6];
  uint8_t cellMask, ntcMask, adcMask, railLow, railHigh;
  int16_t temperatureCenti[6];
  uint32_t alarmBits;
  int32_t bmsMa;
  bool validBmsCurrent, validAlarm;
  float packVoltageV, packCurrentA, packPowerW, shuntVoltageMv;
  bool validInaPack, validInaShunt, validVoltage;
  float rawA, estimateA, wideVoltageV;
  uint8_t megaMode;
  bool overflow, wideValid, rawValid, estimateValid;
};

constexpr uint16_t LEGACY_MASK = 0xFF;
constexpr uint16_t WIDE_MASK = 1U << 8;
inline uint16_t getU16(const uint8_t* data, uint8_t offset) {
  return (uint16_t(data[offset]) << 8) | data[offset + 1];
}
inline uint32_t getU32(const uint8_t* data) {
  return (uint32_t(getU16(data, 0)) << 16) | getU16(data, 2);
}
inline uint8_t sequenceIndex(uint16_t id) {
  return id == 0x104 ? 3 : (id == 0x105 || id == 0x106) ? 5 : 7;
}

// Dekode hanya satu kemunculan ID per siklus.
inline bool decodeFrame(Telemetry &t, const CanFrame &frame) {
  const uint16_t id = frame.can_id;
  const uint8_t *d = frame.data;
  if (frame.can_dlc != 8 || id < 0x100 || id > 0x10A || t.seq != d[sequenceIndex(id)]) return false;
  const uint16_t bit = 1U << (id - 0x100);
  if (t.rxMask & bit) return false;
  t.rxMask |= bit;
  switch (id) {
    case 0x100: case 0x101:
      for (uint8_t i = 0; i < 3; ++i) {
        const uint8_t ch = (id == 0x100 ? 0 : 3) + i;
        t.cellMv[ch] = getU16(d, i * 2);
        if (d[6] == 1 && t.cellMv[ch] != 0) t.cellMask |= 1U << ch;
      }
      break;
    case 0x102: case 0x107: {
      const uint8_t start = id == 0x102 ? 0 : 3;
      for (uint8_t i = 0; i < 3; ++i) t.temperatureCenti[start + i] = int16_t(getU16(d, i * 2));
      t.ntcMask |= (d[6] & 7) << start;
      break;
    }
    case 0x103:
      t.packVoltageV = getU16(d, 0) / 1000.0f;
      t.packCurrentA = int16_t(getU16(d, 2)) / 1000.0f;
      t.packPowerW = int16_t(getU16(d, 4));
      t.validInaPack = d[6] == 1 && t.packVoltageV > 0 && t.packVoltageV <= 36;
      break;
    case 0x104:
      t.shuntVoltageMv = int16_t(getU16(d, 0)) / 100.0f;
      t.validInaShunt = d[2] == 1 && inaInRange(inaRawAmp(t.shuntVoltageMv));
      break;
    case 0x105:
      t.bmsMa = int32_t(getU32(d));
      t.validBmsCurrent = d[4] == 1 && t.bmsMa >= -500000 && t.bmsMa <= 500000;
      break;
    case 0x106:
      t.alarmBits = getU32(d);
      t.validAlarm = d[4] == 1;
      break;
    case 0x108:
      t.rawA = int32_t(getU32(d)) / 1000.0f;
      t.wideVoltageV = getU16(d, 4) / 1000.0f;
      t.megaMode = (d[6] >> 2) & 3;
      t.wideValid = (d[6] & 1) && t.megaMode <= 2 && !(d[6] & 0xF0) &&
        t.wideVoltageV > 0 && t.wideVoltageV <= 36 && inaInRange(t.rawA);
      t.overflow = t.wideValid && (d[6] & 2);
      break;
    case 0x109: case 0x10A: {
      const uint8_t start = id == 0x109 ? 0 : 3;
      for (uint8_t i = 0; i < 3; ++i) {
        t.adc[start + i] = getU16(d, i * 2);
        if (t.adc[start + i] <= 1023) t.adcMask |= 1U << (start + i);
      }
      t.railLow |= (d[6] & 7) << start;
      t.railHigh |= ((d[6] >> 3) & 7) << start;
      break;
    }
  }
  return true;
}

// Satu estimasi per siklus untuk Nextion dan MQTT.
// Mode 0x103 tidak diketahui tanpa metadata REV5.
inline void finalizeMeasurement(Telemetry &t) {
  t.ntcMask &= ~(t.railLow | t.railHigh);
  t.validVoltage = t.validInaPack || t.wideValid;
  if (t.wideValid) t.packVoltageV = t.wideVoltageV;
  const float shuntRaw = inaRawAmp(t.shuntVoltageMv);
  t.rawValid = t.wideValid || t.validInaShunt;
  if (!t.wideValid && t.validInaShunt) {
    t.rawA = shuntRaw;
    // Pada Mega lama, indikasi rentang 0x103 berasal dari shunt.
    t.overflow = !t.validInaPack && !fitsCan103(shuntRaw);
  }
  // Basis identik dengan Nextion REV7, shunt 0x104.
  if (INA_CAL_MODE != 0 && t.rawValid) {
    t.estimateA = inaEstimateAmp(t.validInaShunt ? shuntRaw : t.rawA);
    t.estimateValid = inaInRange(t.estimateA);
  }
}

inline int32_t displayCentiAmp(const Telemetry &t, bool jk) {
  if (jk) {
    if (!t.validBmsCurrent) return -1;
    return ((t.bmsMa < 0 ? -t.bmsMa : t.bmsMa) + 5) / 10;
  }
  if (INA_CAL_MODE == 0 ? !t.rawValid : !t.estimateValid) return -1;
  const float a = INA_CAL_MODE == 0 ? t.rawA : t.estimateA;
  return int32_t((a < 0 ? -a : a) * 100.0f + 0.5f);
}
