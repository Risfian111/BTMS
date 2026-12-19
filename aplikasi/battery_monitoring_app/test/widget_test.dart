import 'package:battery_monitoring_app/core/controller.dart';
import 'package:battery_monitoring_app/core/settings.dart';
import 'package:battery_monitoring_app/main.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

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
}
