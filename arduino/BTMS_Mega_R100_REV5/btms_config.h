// Dibuat oleh node tools/sync-firmware.js dari config/system.json. Jangan ubah manual.
#ifndef BTMS_CONFIG_H
#define BTMS_CONFIG_H
#define INA_CAL_MODE 1
#define MODEL_VERIFIED 0
#define MODEL_NAME "PREVIEW"
#define MODEL_VERSION "R100-REV4"
#define GATEWAY_VERSION "ESP32S3-REV8"
#define MEGA_VERSION "Mega-REV5"
#define CURRENT_SIGN_CONVENTION "INA_POSITIVE_BMS_NEGATIVE"
#define BROKER_DEFAULT_HOST "broker.hivemq.com"
#define BROKER_DEFAULT_PORT 1883
#define BROKER_DEFAULT_TLS 0
#define BROKER_DEFAULT_TOPIC "btms/its/cahyo/telemetry/raw"
constexpr float SHUNT_OHM = 0.00075f;
constexpr float MAX_CURRENT_A = 100.0f;
constexpr float R100_OHM = 0.1f;
constexpr float R_LOOP_OHM = 0.057153f;
constexpr float INA_ZERO_A = -0.0054175f;
constexpr float INA_GAIN = 1.57903f;
constexpr float inaRawAmp(float mv) { return mv / (1000.0f * SHUNT_OHM); }
constexpr float inaEstimateAmp(float raw) { return (raw - INA_ZERO_A) * INA_GAIN; }
constexpr bool inaInRange(float a) { return a >= -MAX_CURRENT_A && a <= MAX_CURRENT_A; }
constexpr bool inModelRange(float a) { return a >= -100.0f && a <= 100.0f; }
constexpr bool fitsCan103(float a) { return a >= -32.768f && a <= 32.767f; }
#endif
