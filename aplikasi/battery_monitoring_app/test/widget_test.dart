import 'package:battery_monitoring_app/core/controller.dart';
import 'package:battery_monitoring_app/core/settings.dart';
import 'package:battery_monitoring_app/main.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

/// Font bawaan uji berbentuk kotak lebar, jadi luapan teks hanya bermakna
/// bila font aplikasi yang dipakai.
Future<void> loadFonts() async {
  const families = {
    'Inter': ['Inter-Regular', 'Inter-Medium', 'Inter-SemiBold', 'Inter-Bold'],
    'PlusJakartaSans': ['PlusJakartaSans-SemiBold', 'PlusJakartaSans-Bold', 'PlusJakartaSans-ExtraBold'],
  };
  for (final family in families.entries) {
    final loader = FontLoader(family.key);
    for (final file in family.value) {
      loader.addFont(rootBundle.load('assets/fonts/$file.ttf'));
    }
    await loader.load();
  }
}

final snapshot = <String, dynamic>{
  'config': {
    'cellCount': 6,
    'thresholds': {'cellOverVoltage': 3.65, 'cellUnderVoltage': 2.5, 'overCurrent': 20, 'overTemperature': 45, 'warningRatio': 0.9},
    'warning': {'ov': 3.535, 'uv': 2.8, 'oc': 18, 'ot': 40},
    'battery': {'chemistry': 'LiFePO4', 'configuration': '6S1P', 'nominalCapacityAh': 30, 'effectiveCapacityAh': 22},
  },
  'link': {'state': 'ONLINE', 'transport': 'mqtt', 'simulated': false, 'stale': false},
  'session': {'active': false},
  'events': [
    {'id': 'EV_1', 'type': 'FAULT', 'severity': 'WARNING', 'parameter': 'ntc1', 'target': 'TT01', 'tStart': '2026-12-26T09:00:00Z'},
    {'id': 'EV_2', 'type': 'FAULT', 'severity': 'WARNING', 'parameter': 'cell_voltage', 'target': 'sel3', 'tStart': '2026-12-26T09:01:00Z', 'tEnd': '2026-12-26T09:02:00Z'},
    {'id': 'EV_3', 'type': 'BMS_TRIP', 'source': 'inference', 'parameter': 'trip', 'target': 'pack', 'actual': 0.01, 'unit': 'A', 'tStart': '2026-12-26T09:03:00Z'},
  ],
};

Map<String, dynamic> telemetry({required String state, required String overall, required String direction, bool tripped = false}) => {
      'tServerMs': DateTime.now().millisecondsSinceEpoch,
      'cells': [
        for (var i = 1; i <= 6; i++)
          {'index': i, 'voltage': i == 3 ? null : 3.25 - i / 100, 'voltageValid': i != 3, 'temperature': i == 1 ? null : 29.0 + i},
      ],
      'pack': {'voltage': 19.46, 'current': 23.27, 'power': 452.8, 'ahSession': 12.345, 'whSession': 240.7, 'socIndicative': null},
      'voltage': {'min': 3.19, 'minCell': 6, 'max': 3.24, 'maxCell': 1, 'delta': 0.05},
      'temp': {'min': 31.0, 'minSensor': 2, 'max': 35.0, 'maxSensor': 6, 'avg': 33.0},
      'current': {'rawNormalized': 14.73, 'compensatedNormalized': 23.27, 'bms': 23.31, 'method': 'INA_EST', 'direction': direction},
      'status': {
        'state': state,
        'overall': overall,
        'bmsTripped': tripped,
        'tripSource': tripped ? 'inference' : null,
        'parameters': {
          'ov': {'state': 'NORMAL', 'hasData': true, 'actual': 3.24, 'target': 'sel1', 'threshold': 3.65, 'validCount': 5, 'channelCount': 6},
          'uv': {'state': 'NORMAL', 'hasData': true, 'actual': 3.19, 'target': 'sel6', 'threshold': 2.5, 'validCount': 5, 'channelCount': 6},
          'oc': {'state': 'ALARM', 'hasData': true, 'actual': 23.31, 'target': 'pack', 'threshold': 20},
          'ot': {'state': 'UNKNOWN', 'hasData': false, 'actual': null, 'threshold': 45},
        },
      },
      'link': {'state': 'ONLINE', 'transport': 'mqtt', 'simulated': false, 'stale': false},
      'session': {
        'active': true,
        'id': 'S08',
        'metadata': {'wirewoundCount': 4, 'cellSpacingMm': 19, 'workingFluid': 'Tanpa fluida', 'repetition': 2},
      },
    };

void main() {
  testWidgets('aplikasi tampil dengan 5 tab dan meminta alamat server', (tester) async {
    await tester.pumpWidget(BtmsApp(
      settings: AppSettings.memory(),
      controller: BtmsController(),
      autoConnect: false,
    ));
    await tester.pumpAndSettle();

    // Tanpa alamat server, halaman Pengaturan langsung terbuka.
    expect(find.text('Server BTMS'), findsOneWidget);
    await tester.tap(find.byType(BackButton));
    await tester.pumpAndSettle();

    for (final label in ['Ringkasan', 'Sel', 'Termal', 'Daya', 'Proteksi']) {
      expect(find.descendant(of: find.byType(NavigationBar), matching: find.text(label)), findsOneWidget);
    }
    expect(find.text('Belum diatur'), findsOneWidget);
  });

  testWidgets('kelima halaman memuat payload server pada layar ponsel tanpa luapan', (tester) async {
    await tester.runAsync(loadFonts);
    tester.view.physicalSize = const Size(360, 740);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final c = BtmsController()..alertsOn = false;
    c.receive(snapshot: snapshot, telemetry: telemetry(state: 'UNKNOWN', overall: 'NORMAL', direction: 'DISCHARGING'));
    await tester.pumpWidget(BtmsApp(settings: AppSettings.memory(serverUrl: 'http://127.0.0.1:3000'), controller: c, autoConnect: false));
    await tester.pump(const Duration(seconds: 1));

    /// Membuka tab lalu menggulir sampai bawah, karena isi halaman dibangun saat terlihat.
    Future<void> visit(String label, List<String> texts) async {
      await tester.tap(find.descendant(of: find.byType(NavigationBar), matching: find.text(label)));
      await tester.pump(const Duration(seconds: 1));
      final page = find.byType(ListView).hitTestable().first;
      final missing = [...texts];
      for (var i = 0; i < 12; i++) {
        missing.removeWhere((text) => find.text(text).evaluate().isNotEmpty);
        await tester.drag(page, const Offset(0, -300));
        await tester.pump(const Duration(milliseconds: 500));
      }
      expect(tester.takeException(), isNull, reason: 'halaman $label');
      expect(missing, isEmpty, reason: 'halaman $label');
    }

    expect(find.text('LiFePO4 · 6S1P · 22 Ah'), findsOneWidget);
    expect(find.text('Discharge'), findsOneWidget);
    expect(find.text('UNKNOWN'), findsOneWidget);
    expect(find.text('4 wirewound · 19 mm · Tanpa fluida · R2'), findsOneWidget);
    await visit('Ringkasan', ['Tanpa data', 'Sel 3']);
    await visit('Sel', ['Tidak valid']);
    await visit('Termal', ['Suhu maks']);
    await visit('Daya', ['Arus utama · Discharge', '23.27 A', '23.31 A', '14.73 A']);
    await visit('Proteksi', ['5/6 sensor', 'Tanpa data', 'Sensor suhu TT01', 'Tegangan sel tidak valid · Sel 3', 'Trip, perkiraan']);

    // Label terpanjang beserta banner trip, lalu setiap tab dibuka.
    c.receive(snapshot: snapshot, telemetry: telemetry(state: 'BMS_TRIP_CONFIRMED', overall: 'BMS_TRIP', direction: 'UNKNOWN', tripped: true));
    await tester.pump(const Duration(seconds: 1));
    await visit('Proteksi', []);
    await tester.tap(find.descendant(of: find.byType(NavigationBar), matching: find.text('Ringkasan')));
    await tester.pump(const Duration(seconds: 1));
    await tester.drag(find.byType(ListView).hitTestable().first, const Offset(0, 4000));
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('Trip JK terkonfirmasi'), findsOneWidget);
    expect(find.text('Arah UNKNOWN'), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
  });
}
