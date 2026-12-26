#pragma once
// Salin sebagai secrets.h dan isi hanya pada komputer pengembangan.
// WiFi sengaja tidak diaktifkan jika SSID kosong. Tidak dicetak di USB.
#define WIFI_SSID ""
#define WIFI_PASSWORD ""
#define MQTT_SERVER BROKER_DEFAULT_HOST
#define MQTT_PORT BROKER_DEFAULT_PORT
#define MQTT_TOPIC BROKER_DEFAULT_TOPIC
#define MQTT_CLIENT_ID "BTMS_ESP32S3_CAHYO_01"
#define MQTT_TLS BROKER_DEFAULT_TLS
#define MQTT_USERNAME ""
#define MQTT_PASSWORD ""
#define MQTT_ROOT_CA ""  // PEM CA broker wajib diisi jika MQTT_TLS=1
