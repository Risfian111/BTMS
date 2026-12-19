import 'package:battery_monitoring_app/core/models.dart';
import 'package:battery_monitoring_app/core/settings.dart';
import 'package:flutter_test/flutter_test.dart';

/// Potongan payload 'telemetry' asli dari server (mode simulasi).
final payload = {
  'tServerMs': 1795756338879,
  'cells': [
    {'index': 1, 'voltage': 3.3626, 'voltageValid': true, 'temperature': 29.03, 'bmsVoltage': null},
    {'index': 2, 'voltage': 3.62, 'voltageValid': true, 'temperature': 31.11},
  ],
  'pack': {'voltage': 20.1455, 'current': -8.827, 'power': -177.83, 'ahSession': 0, 'whSession': 0, 'socIndicative': 100},
  'voltage': {'min': 3.3491, 'minCell': 3, 'max': 3.3626, 'maxCell': 1, 'delta': 0.0135},
  'temp': {'min': 29.03, 'minSensor': 1, 'max': 31.11, 'maxSensor': 4, 'avg': 29.8},
  'status': {
    'overall': 'WARNING',
    'parameters': {
      'ov': {'state': 'NORMAL', 'actual': 3.3626, 'target': 'sel1', 'threshold': 3.65},
      'oc': {'state': 'ALARM', 'actual': 21.0, 'target': 'pack', 'threshold': 20},
    },
    'bmsTripped': false,
  },
  'link': {'state': 'ONLINE', 'simulated': true, 'stale': false},
  'session': {'active': false},
};

void main() {
  test('parsing telemetri dari server', () {
    final d = Telemetry.fromJson(payload);
    expect(d.cells.length, 2);
    expect(d.packVoltage, closeTo(20.1455, 1e-9));
    expect(d.maxCell, 1);
    expect(d.tDelta, closeTo(2.08, 1e-9));
    expect(d.overall, Level.warning);
    expect(d.params['oc']!.level, Level.alarm);
    expect(d.link!.simulated, isTrue);
  });

  test('status sel & kedekatan ke batas sama dengan web', () {
    const th = Thresholds();
    final d = Telemetry.fromJson(payload);
    expect(cellLevel(d.cells[0], th).level, Level.normal);
    expect(cellLevel(d.cells[1], th).level, Level.warning); // > 3.535 V
    expect(closeness('ov', d.params['ov'], th), closeTo((3.3626 - 2.5) / 1.15, 1e-9));
    expect(closeness('oc', d.params['oc'], th), 1.0); // dibatasi 100%
    expect(prettyTarget('sensor4'), 'Sensor 4');
  });

  test('alamat server dinormalkan', () {
    expect(AppSettings.normalizeUrl('192.168.1.7'), 'http://192.168.1.7:3000');
    expect(AppSettings.normalizeUrl('http://10.0.0.2:8080/'), 'http://10.0.0.2:8080');
  });
}
