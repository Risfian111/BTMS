import 'package:battery_monitoring_app/core/models.dart';
import 'package:battery_monitoring_app/core/settings.dart';
import 'package:flutter_test/flutter_test.dart';

/// Potongan payload 'telemetry' dari server V1 (mode simulasi), discharge negatif.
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

/// Potongan payload dari server sekarang: discharge positif, kanal arus terpisah.
final current = {
  'tServerMs': 1798000000000,
  'cells': [
    {'index': 1, 'voltage': 3.25, 'voltageValid': true, 'temperature': 30},
    {'index': 2, 'voltage': 2.79, 'voltageValid': true, 'temperature': 30},
    {'index': 3, 'voltage': null, 'voltageValid': false, 'temperature': null},
  ],
  'pack': {'voltage': 19.5, 'current': 10, 'power': 195, 'ahSession': null, 'whSession': null, 'socIndicative': null},
  'current': {
    'raw': 6.328, 'rawNormalized': 6.328, 'compensatedNormalized': 10, 'signedBms': -9.9, 'bms': 9.9,
    'method': 'INA_EST', 'direction': 'DISCHARGING',
  },
  'status': {
    'state': 'UNKNOWN',
    'overall': 'NORMAL',
    'parameters': {
      'ov': {'state': 'NORMAL', 'hasData': true, 'actual': 3.25, 'target': 'sel1', 'threshold': 3.65, 'validCount': 5, 'channelCount': 6},
      'oc': {'state': 'NORMAL', 'hasData': true, 'actual': 10, 'target': 'pack', 'threshold': 20, 'validCount': null, 'channelCount': null},
      'ot': {'state': 'UNKNOWN', 'hasData': false, 'actual': null, 'target': null, 'threshold': 45},
    },
    'bmsTripped': false,
  },
};

Map<String, dynamic> withStatus(String state, String overall) =>
    {...current, 'status': {'state': state, 'overall': overall, 'parameters': <String, dynamic>{}}};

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

  test('arah arus mengikuti server dan tidak ditebak dari tanda', () {
    final d = Telemetry.fromJson(current);
    expect(directionLabel(d.direction), 'Discharge');
    expect([d.packCurrent, d.estimatedCurrent, d.rawCurrent, d.jkCurrent], [10, 10, 6.328, 9.9]);
    expect(methodLabels[d.method], 'INA226 EST');
    expect(directionLabel('CHARGING'), 'Charge');
    expect(directionLabel('IDLE'), 'Diam');
    expect(directionLabel('UNKNOWN'), 'Arah UNKNOWN');
    // Server V1 tidak mengirim arah: tidak ada label yang dibuat-buat.
    expect(directionLabel(Telemetry.fromJson(payload).direction), '--');
  });

  test('status tanpa data tidak tampak normal', () {
    final d = Telemetry.fromJson(current);
    expect(d.overall, Level.waiting);
    expect(d.overallLabel, 'UNKNOWN');
    expect(d.params['oc']!.level, Level.normal);
    expect([d.params['ov']!.level, d.params['ov']!.label], [Level.warning, '5/6 sensor']);
    expect([d.params['ot']!.level, d.params['ot']!.label], [Level.waiting, 'Tanpa data']);
    expect(d.soc, isNull);
    final fault = Telemetry.fromJson(withStatus('SENSOR_FAULT', 'WARNING'));
    expect([fault.overall, fault.overallLabel], [Level.warning, 'Gangguan sensor']);
    final trip = Telemetry.fromJson(withStatus('BMS_TRIP_INFERRED', 'BMS_TRIP'));
    expect([trip.overall, trip.overallLabel], [Level.trip, 'Trip JK (perkiraan)']);
    expect(Telemetry.fromJson(withStatus('NORMAL', 'NORMAL')).overallLabel, 'Normal');
    // Server V1 hanya mengirim overall.
    expect(Telemetry.fromJson(payload).overallLabel, 'Perhatian');
  });

  test('batas perhatian dan kapasitas memakai konfigurasi server', () {
    final config = BtmsConfig.fromJson({
      'cellCount': 6,
      'thresholds': {'cellOverVoltage': 3.65, 'cellUnderVoltage': 2.5},
      'warning': {'ov': 3.535, 'uv': 2.8},
      'battery': {'chemistry': 'LiFePO4', 'configuration': '6S1P', 'nominalCapacityAh': 30, 'effectiveCapacityAh': 22},
    });
    expect(config.capacityAh, 22);
    final cells = Telemetry.fromJson(current).cells;
    expect(cellLevel(cells[0], config.thresholds).level, Level.normal);
    expect(cellLevel(cells[1], config.thresholds).text, 'Perhatian');
    expect(cellLevel(cells[2], config.thresholds).text, 'Tidak valid');
  });

  test('gangguan, alarm, dan trip dibedakan pada riwayat', () {
    ProtectionEvent ev(Map<String, dynamic> j) => ProtectionEvent.fromJson({'id': 'EV_1', ...j});
    final ntc = ev({'type': 'FAULT', 'severity': 'WARNING', 'parameter': 'ntc1', 'target': 'TT01'});
    expect([ntc.level, ntc.typeLabel, ntc.name, ntc.place, ntc.valueText], [Level.warning, 'Gangguan', 'Sensor suhu TT01', '', '']);
    final low = ev({'type': 'ALARM', 'severity': 'ALARM', 'parameter': 'uv', 'target': 'sel2', 'actual': 2.49, 'unit': 'V'});
    expect([low.level, low.typeLabel, low.name, low.place, low.valueText], [Level.alarm, 'Alarm', 'Tegangan Rendah', 'Sel 2', '2.490 V']);
    final guess = ev({'type': 'BMS_TRIP', 'source': 'inference', 'parameter': 'trip', 'target': 'pack', 'actual': 0.01, 'unit': 'A'});
    expect([guess.level, guess.typeLabel, guess.name], [Level.trip, 'Trip, perkiraan', 'Pemutusan oleh JK BMS']);
    expect(ev({'type': 'BMS_TRIP', 'source': 'jkbms', 'parameter': 'trip'}).typeLabel, 'Trip');
    expect(ev({'type': 'ALARM', 'parameter': 'bms_alarm', 'actual': 4096, 'unit': 'bit'}).valueText, '0x00001000');
  });

  test('label sesi memakai jumlah wirewound', () {
    expect(SessionInfo.fromJson({
      'active': true,
      'metadata': {'wirewoundCount': 4, 'cellSpacingMm': 19, 'workingFluid': 'Metanol', 'repetition': 2, 'cRate': null},
    }).label, '4 wirewound · 19 mm · Metanol · R2');
    expect(SessionInfo.fromJson({'metadata': {'wirewoundCount': null, 'cRate': '0.4C'}}).label, '0.4C');
  });

  test('alamat server dinormalkan', () {
    expect(AppSettings.normalizeUrl('192.168.1.7'), 'http://192.168.1.7:3000');
    expect(AppSettings.normalizeUrl('http://10.0.0.2:8080/'), 'http://10.0.0.2:8080');
  });
}
