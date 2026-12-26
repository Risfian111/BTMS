import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:socket_io_client/socket_io_client.dart' as io;

import 'models.dart';

/// Satu titik deret waktu (x = epoch ms).
class Pt {
  const Pt(this.x, this.y);
  final double x;
  final double? y;
}

/// State klien terpusat, padanan public/js/store.js + socket.js di web.
/// Semua halaman membaca dari sini.
class BtmsController extends ChangeNotifier {
  static const maxPoints = 1200; // 20 menit pada 1 Hz
  static const staleAfter = Duration(seconds: 5);

  io.Socket? _socket;
  Timer? _ticker;
  String? url;

  BtmsConfig? config;
  LinkState? link;
  Telemetry? telemetry;
  SessionInfo session = const SessionInfo();
  List<ProtectionEvent> events = [];
  final Map<String, List<Pt>> series = {};
  String? notice;
  bool socketConnected = false;
  bool everConnected = false;
  DateTime? lastRxAt;

  /// Dipanggil saat status naik ke ALARM/BMS TRIP (untuk SnackBar di UI).
  final _alarmController = StreamController<String>.broadcast();
  Stream<String> get alarms => _alarmController.stream;
  bool alertsOn = true;
  Level _lastLevel = Level.waiting;

  Thresholds get th => config?.thresholds ?? const Thresholds();
  int get cellCount => config?.cellCount ?? telemetry?.cells.length ?? 6;

  /// Data basi: socket putus, server bilang link stale, atau >5 dtk tanpa sampel.
  bool get stale {
    if (!socketConnected) return true;
    if (link?.stale == true) return true;
    final rx = lastRxAt;
    return rx != null && DateTime.now().difference(rx) > staleAfter;
  }

  int? get secondsSinceRx => lastRxAt == null ? null : DateTime.now().difference(lastRxAt!).inSeconds;

  void connect(String serverUrl) {
    if (serverUrl.isEmpty) return;
    if (url == serverUrl && _socket != null) return;
    _disposeSocket();
    url = serverUrl;
    _reset();

    final s = io.io(
      serverUrl,
      io.OptionBuilder()
          .setTransports(['websocket', 'polling'])
          .enableForceNew()
          .enableReconnection()
          .setReconnectionDelay(1500)
          .disableAutoConnect()
          .build(),
    );
    _socket = s;

    s.onConnect((_) {
      socketConnected = true;
      everConnected = true;
      notifyListeners();
    });
    s.onDisconnect((_) {
      socketConnected = false;
      notifyListeners();
    });
    s.on('snapshot', (d) => _applySnapshot(asMap(d)));
    s.on('telemetry', (d) => _applyTelemetry(asMap(d)));
    s.on('link', (d) {
      link = LinkState.fromJson(asMap(d));
      notifyListeners();
    });
    s.on('session', (d) {
      session = SessionInfo.fromJson(asMap(d));
      notifyListeners();
    });
    s.on('event', (d) {
      final ev = ProtectionEvent.fromJson(asMap(asMap(d)['event']));
      final i = events.indexWhere((e) => e.id == ev.id);
      if (i == -1) {
        events.insert(0, ev);
      } else {
        events[i] = ev;
      }
      notifyListeners();
    });
    s.on('events', (d) {
      if (d is List) events = d.map((e) => ProtectionEvent.fromJson(asMap(e))).toList().reversed.toList();
      notifyListeners();
    });
    s.on('notice', (d) {
      notice = asMap(d)['message']?.toString();
      notifyListeners();
    });
    s.connect();

    _ticker = Timer.periodic(const Duration(seconds: 1), (_) => notifyListeners());
  }

  void reconnect() {
    final u = url;
    url = null;
    if (u != null) connect(u);
  }

  void acknowledge(String id) => _socket?.emitWithAck('event:acknowledge', id, ack: (_) {});

  void dismissNotice() {
    notice = null;
    notifyListeners();
  }

  /// Cek alamat server lewat GET /api/health (untuk tombol "Tes koneksi").
  static Future<String> testServer(String serverUrl) async {
    try {
      final res = await http.get(Uri.parse('$serverUrl/api/health')).timeout(const Duration(seconds: 4));
      if (res.statusCode != 200) return 'Server menjawab ${res.statusCode}';
      final j = asMap(jsonDecode(res.body));
      final l = LinkState.fromJson(asMap(j['link']));
      final src = l.simulated ? 'simulasi' : (j['source']?.toString() ?? 'perangkat');
      return l.online ? 'Terhubung · data $src aktif' : 'Server aktif, perangkat belum terhubung';
    } on TimeoutException {
      return 'Tidak ada jawaban. Cek IP, WiFi, dan firewall laptop.';
    } catch (e) {
      return 'Gagal: ${e.toString().split('\n').first}';
    }
  }

  // ---------------------------------------------------------------------------

  void _reset() {
    config = null;
    link = null;
    telemetry = null;
    session = const SessionInfo();
    events = [];
    series.clear();
    socketConnected = false;
    everConnected = false;
    lastRxAt = null;
    _lastLevel = Level.waiting;
  }

  /// Payload server tanpa koneksi jaringan, untuk uji tampilan.
  @visibleForTesting
  void receive({required Map<String, dynamic> snapshot, required Map<String, dynamic> telemetry}) {
    socketConnected = everConnected = true;
    _applySnapshot(snapshot);
    _applyTelemetry(telemetry);
  }

  void _applySnapshot(Map<String, dynamic> s) {
    config = BtmsConfig.fromJson(asMap(s['config']));
    link = s['link'] == null ? null : LinkState.fromJson(asMap(s['link']));
    if (s['telemetry'] != null) telemetry = Telemetry.fromJson(asMap(s['telemetry']));
    session = SessionInfo.fromJson(asMap(s['session']));
    // Server menyimpan event lama -> baru; tampilkan yang terbaru di atas.
    events = (s['events'] as List? ?? const []).map((e) => ProtectionEvent.fromJson(asMap(e))).toList().reversed.toList();
    _lastLevel = telemetry?.overall ?? Level.waiting;

    series.clear();
    asMap(asMap(s['chart'])['series']).forEach((key, pts) {
      if (pts is! List) return;
      series[key] = pts.map((p) {
        final m = asMap(p);
        return Pt(asDouble(m['x']) ?? 0, asDouble(m['y']));
      }).toList();
    });
    // ΔT tidak dikirim server; turunkan dari tmax - tmin (sama seperti web).
    final tmax = series['tmax'] ?? const [];
    final tmin = series['tmin'] ?? const [];
    series['dt'] = [
      for (var i = 0; i < tmax.length; i++)
        Pt(tmax[i].x, (tmax[i].y != null && i < tmin.length && tmin[i].y != null) ? tmax[i].y! - tmin[i].y! : null),
    ];
    notifyListeners();
  }

  void _applyTelemetry(Map<String, dynamic> j) {
    final d = Telemetry.fromJson(j);
    telemetry = d;
    lastRxAt = DateTime.now();
    if (d.link != null) link = d.link;
    if (d.session != null) session = d.session!;
    _pushSeries(d);
    _checkAlarm(d);
    notifyListeners();
  }

  void _pushSeries(Telemetry d) {
    final x = d.t.millisecondsSinceEpoch.toDouble();
    void push(String k, double? y) {
      final list = series.putIfAbsent(k, () => []);
      list.add(Pt(x, y));
      if (list.length > maxPoints) list.removeRange(0, list.length - maxPoints);
    }

    push('pv', d.packVoltage);
    push('pi', d.packCurrent);
    push('pw', d.packPower);
    push('wh', d.whSession);
    push('soc', d.soc);
    push('tmin', d.tMin);
    push('tmax', d.tMax);
    push('tavg', d.tAvg);
    push('dv', d.vDelta);
    push('dt', d.tDelta);
    for (var i = 0; i < cellCount; i++) {
      final c = i < d.cells.length ? d.cells[i] : null;
      push('cv$i', c?.voltage);
      push('ct$i', c?.temperature);
    }
  }

  /// Getar + bunyi hanya saat status NAIK ke ALARM atau BMS TRIP.
  void _checkAlarm(Telemetry d) {
    final lvl = d.overall;
    final rose = lvl.index >= Level.alarm.index && lvl.index > _lastLevel.index;
    _lastLevel = lvl;
    if (!rose) return;
    final active = d.params.entries
        .where((e) => e.value.level.index >= Level.alarm.index)
        .map((e) => params[e.key]?.name ?? e.key)
        .join(', ');
    final msg = lvl == Level.trip ? 'BMS TRIP · arus terputus' : 'ALARM · ${active.isEmpty ? 'cek proteksi' : active}';
    if (alertsOn) {
      HapticFeedback.vibrate();
      SystemSound.play(SystemSoundType.alert);
    }
    _alarmController.add(msg);
  }

  void _disposeSocket() {
    _ticker?.cancel();
    _ticker = null;
    _socket?.clearListeners();
    _socket?.disconnect();
    _socket?.dispose();
    _socket = null;
  }

  @override
  void dispose() {
    _disposeSocket();
    _alarmController.close();
    super.dispose();
  }
}
