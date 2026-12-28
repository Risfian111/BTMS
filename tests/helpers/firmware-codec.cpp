// Host bridge to the same C++ functions compiled by both Arduino sketches.
// No hardware driver, WiFi, MQTT connection or serial port.
#include "../../arduino/BTMS_Mega_R100_REV5/can_pack.h"
#include "../../arduino/BTMS_ESP32S3_Current_REV8/measurement.h"

namespace {
Telemetry t;
CanFrame frame;
}
extern "C" {
void reset(uint8_t seq) { t = Telemetry{}; t.seq = seq; }
void pack(float volts, float raw, float selected, int valid, int wide) {
  frame.can_id = 0x103;
  frame.can_dlc = 8;
  encodePack103(frame.data, t.seq, valid, volts, selected);
  decodeFrame(t, frame);
  if (wide) {
    frame.can_id = 0x108;
    encodePack108(frame.data, t.seq, valid, volts, raw, selected);
    decodeFrame(t, frame);
  }
}
int receive(unsigned id, unsigned high, unsigned low, unsigned len) {
  frame.can_id = id;
  frame.can_dlc = len;
  putU16(frame.data, 0, high >> 16);
  putU16(frame.data, 2, high);
  putU16(frame.data, 4, low >> 16);
  putU16(frame.data, 6, low);
  return decodeFrame(t, frame);
}
void finish() { finalizeMeasurement(t); }
int valid103() { return t.validInaPack; }
int overflow() { return t.overflow; }
float voltage() { return t.validVoltage ? t.packVoltageV : __builtin_nanf(""); }
float legacy() { return t.validInaPack ? t.packCurrentA : __builtin_nanf(""); }
float raw() { return t.rawValid ? t.rawA : __builtin_nanf(""); }
float est() { return t.estimateValid ? t.estimateA : __builtin_nanf(""); }
int ac01() { return displayCentiAmp(t, false); }
int ac02() { return displayCentiAmp(t, true); }
int mask() { return t.ntcMask; }
int cells() { return t.cellMask; }
int alarmValid() { return t.validAlarm; }
uint32_t alarms() { return t.alarmBits; }
}
