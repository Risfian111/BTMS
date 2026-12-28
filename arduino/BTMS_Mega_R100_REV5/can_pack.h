#pragma once
#include <stdint.h>
#include "btms_config.h"

inline void putU16(uint8_t *data, uint8_t index, uint16_t value) {
  data[index] = value >> 8;
  data[index + 1] = value & 0xFF;
}

inline int32_t roundedSigned(float value) {
  return int32_t(value >= 0 ? value + 0.5f : value - 0.5f);
}

// 0x103 dipertahankan sesuai mode Mega REV4. Data dengan flag nol
// hanyalah padding transport dan tidak boleh dibaca sebagai hasil ukur.
inline void encodePack103(uint8_t *data, uint8_t seq, bool valid, float v, float a) {
  const bool ok = valid && v > 0 && v <= 36 && fitsCan103(a);
  putU16(data, 0, ok ? roundedSigned(v * 1000) : 0);
  putU16(data, 2, ok ? uint16_t(roundedSigned(a * 1000)) : 0);
  putU16(data, 4, ok ? uint16_t(roundedSigned(a * v)) : 0);
  data[6] = ok ? 1 : 0;
  data[7] = seq;
}

// 0x108 berisi arus MENTAH int32, termasuk bila mode lokal COMPENSATED.
// Bit 1 berarti arus terpilih terlalu besar untuk 0x103.
inline void encodePack108(uint8_t *data, uint8_t seq, bool valid, float v, float raw, float selected) {
  const bool ok = valid && v > 0 && v <= 36 && inaInRange(raw);
  const uint32_t ma = ok ? uint32_t(roundedSigned(raw * 1000)) : 0;
  putU16(data, 0, ma >> 16);
  putU16(data, 2, ma & 0xFFFF);
  putU16(data, 4, ok ? roundedSigned(v * 1000) : 0);
  data[6] = uint8_t((INA_CAL_MODE << 2) | (ok ? 1 : 0) | (ok && !fitsCan103(selected) ? 2 : 0));
  data[7] = seq;
}

static_assert(fitsCan103(-32.768f) && fitsCan103(32.767f), "CAN bounds");
static_assert(!fitsCan103(-32.769f) && !fitsCan103(32.768f), "CAN overflow");
