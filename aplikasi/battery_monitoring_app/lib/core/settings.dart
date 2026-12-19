import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Pengaturan yang disimpan di HP: alamat server, tema, dan alarm.
class AppSettings extends ChangeNotifier {
  AppSettings._(this._prefs);

  final SharedPreferences? _prefs;

  String serverUrl = '';
  ThemeMode themeMode = ThemeMode.system;
  bool alertsOn = true;

  static Future<AppSettings> load() async {
    final prefs = await SharedPreferences.getInstance();
    final s = AppSettings._(prefs);
    s.serverUrl = prefs.getString('serverUrl') ?? '';
    s.themeMode = ThemeMode.values.firstWhere(
      (m) => m.name == prefs.getString('theme'),
      orElse: () => ThemeMode.system,
    );
    s.alertsOn = prefs.getBool('alerts') ?? true;
    return s;
  }

  /// Untuk tes widget (tanpa penyimpanan).
  factory AppSettings.memory({String serverUrl = ''}) => AppSettings._(null)..serverUrl = serverUrl;

  bool get hasServer => serverUrl.isNotEmpty;

  Future<void> setServerUrl(String url) async {
    serverUrl = normalizeUrl(url);
    await _prefs?.setString('serverUrl', serverUrl);
    notifyListeners();
  }

  Future<void> setThemeMode(ThemeMode m) async {
    themeMode = m;
    await _prefs?.setString('theme', m.name);
    notifyListeners();
  }

  Future<void> setAlerts(bool on) async {
    alertsOn = on;
    await _prefs?.setBool('alerts', on);
    notifyListeners();
  }

  /// "192.168.1.7" -> "http://192.168.1.7:3000"
  static String normalizeUrl(String input) {
    var s = input.trim();
    if (s.isEmpty) return s;
    while (s.endsWith('/')) {
      s = s.substring(0, s.length - 1);
    }
    if (!s.contains('://')) s = 'http://$s';
    final uri = Uri.tryParse(s);
    if (uri != null && !uri.hasPort) s = '$s:3000';
    return s;
  }
}
