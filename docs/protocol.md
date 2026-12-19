# Serial Protocol

> **Catatan:** contoh di bawah adalah format awal dan tidak lagi sesuai
> parser. Parser saat ini (`server/pipeline/parse.js`) membaca baris JSON
> ber-checksum seperti `#{"s":..,"t":..,"vn":[..],"i":[..],"tc":[..]}*4B`,
> lihat bagian "Komunikasi Arduino" di README. Payload MQTT ESP32 (sumber
> default) dijelaskan di bagian "MQTT dan database" di README.

The dashboard expects one JSON telemetry object per line.

Example:

```json
{
  "timestamp": 123456,
  "cellVoltage": [3.31,3.32,3.30,3.33,3.31,3.32],
  "temperature": [30.5,30.8,31.0,30.6,30.9,30.7],
  "packVoltage": 19.79,
  "packCurrent": 5.0,
  "packPower": 98.95,
  "consumedAh": 0.12,
  "consumedWh": 2.37,
  "soc": 99.5
}
```

Use newline (`\\n`) as the packet delimiter.

If the real firmware uses a checksum/framed binary protocol, replace `server/serial/frame.js` and keep the parsed output schema unchanged.
