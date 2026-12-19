// Model data dari server BTMS. Bentuknya mengikuti payload Socket.IO
// 'snapshot' dan 'telemetry' (server/realtime/hub.js, pipeline/derive.js,
// pipeline/protect.js). Semua field toleran terhadap null.

Map<String, dynamic> asMap(dynamic v) {
  if (v is Map<String, dynamic>) return v;
  if (v is Map) return v.map((k, val) => MapEntry(k.toString(), val));
  return <String, dynamic>{};
}

double? asDouble(dynamic v) {
  if (v == null) return null;
  if (v is num) return v.isFinite ? v.toDouble() : null;
  return double.tryParse(v.toString());
}

int? asInt(dynamic v) {
  if (v == null) return null;
  if (v is int) return v;
  if (v is num) return v.toInt();
  return int.tryParse(v.toString());
}

DateTime? asDate(dynamic v) {
  if (v == null) return null;
  if (v is num) return DateTime.fromMillisecondsSinceEpoch(v.toInt());
  return DateTime.tryParse(v.toString())?.toLocal();
}

/// Empat tingkat status proteksi: NORMAL < WARNING < ALARM < BMS_TRIP.
enum Level { waiting, normal, warning, alarm, trip }

Level levelOf(String? s) {
  switch (s) {
    case 'BMS_TRIP':
      return Level.trip;
    case 'ALARM':
      return Level.alarm;
    case 'WARNING':
      return Level.warning;
    case 'NORMAL':
      return Level.normal;
    default:
      return Level.waiting;
  }
}

String levelLabel(Level l) => switch (l) {
      Level.trip => 'BMS Trip',
      Level.alarm => 'Alarm',
      Level.warning => 'Perhatian',
      Level.normal => 'Normal',
      Level.waiting => 'Menunggu',
    };

class Thresholds {
  const Thresholds({
    this.cellOverVoltage = 3.65,
    this.cellUnderVoltage = 2.5,
    this.overCurrent = 20,
    this.overTemperature = 45,
    this.warningRatio = 0.9,
  });

  final double cellOverVoltage;
  final double cellUnderVoltage;
  final double overCurrent;
  final double overTemperature;
  final double warningRatio;

  double get span => cellOverVoltage - cellUnderVoltage;

  factory Thresholds.fromJson(Map<String, dynamic> j) => Thresholds(
        cellOverVoltage: asDouble(j['cellOverVoltage']) ?? 3.65,
        cellUnderVoltage: asDouble(j['cellUnderVoltage']) ?? 2.5,
        overCurrent: asDouble(j['overCurrent']) ?? 20,
        overTemperature: asDouble(j['overTemperature']) ?? 45,
        warningRatio: asDouble(j['warningRatio']) ?? 0.9,
      );
}

class BtmsConfig {
  const BtmsConfig({
    required this.cellCount,
    required this.thresholds,
    this.chemistry,
    this.configuration,
    this.capacityAh,
    this.deadband = 0.2,
  });

  final int cellCount;
  final Thresholds thresholds;
  final String? chemistry;
  final String? configuration;
  final double? capacityAh;
  final double deadband;

  factory BtmsConfig.fromJson(Map<String, dynamic> j) {
    final b = asMap(j['battery']);
    return BtmsConfig(
      cellCount: asInt(j['cellCount']) ?? asInt(b['cellCount']) ?? 6,
      thresholds: Thresholds.fromJson(asMap(j['thresholds'])),
      chemistry: b['chemistry']?.toString(),
      configuration: b['configuration']?.toString(),
      capacityAh: asDouble(b['capacityAh']),
      deadband: asDouble(j['tripCurrentDeadband']) ?? 0.2,
    );
  }
}

class Cell {
  const Cell({
    required this.index,
    this.voltage,
    this.voltageValid = true,
    this.temperature,
    this.bmsVoltage,
  });

  final int index;
  final double? voltage;
  final bool voltageValid;
  final double? temperature;
  final double? bmsVoltage;

  factory Cell.fromJson(Map<String, dynamic> j) => Cell(
        index: asInt(j['index']) ?? 0,
        voltage: asDouble(j['voltage']),
        voltageValid: j['voltageValid'] != false,
        temperature: asDouble(j['temperature']),
        bmsVoltage: asDouble(j['bmsVoltage']),
      );
}

class ParamStatus {
  const ParamStatus({required this.level, this.actual, this.threshold, this.target});

  final Level level;
  final double? actual;
  final double? threshold;
  final String? target;

  factory ParamStatus.fromJson(Map<String, dynamic> j) => ParamStatus(
        level: levelOf(j['state']?.toString()),
        actual: asDouble(j['actual']),
        threshold: asDouble(j['threshold']),
        target: j['target']?.toString(),
      );
}

class LinkState {
  const LinkState({this.state, this.simulated = false, this.stale = false, this.transport});

  final String? state;
  final bool simulated;
  final bool stale;
  final String? transport;

  bool get online => state == 'ONLINE';

  factory LinkState.fromJson(Map<String, dynamic> j) => LinkState(
        state: j['state']?.toString(),
        simulated: j['simulated'] == true,
        stale: j['stale'] == true,
        transport: j['transport']?.toString(),
      );
}

class SessionInfo {
  const SessionInfo({this.active = false, this.id, this.label, this.startedAt});

  final bool active;
  final String? id;
  final String? label;
  final DateTime? startedAt;

  factory SessionInfo.fromJson(Map<String, dynamic> j) {
    final m = asMap(j['metadata']);
    final parts = [
      m['cRate'],
      if (m['cellSpacingMm'] != null) '${m['cellSpacingMm']} mm',
      m['workingFluid'],
      if (m['repetition'] != null) 'R${m['repetition']}',
    ].whereType<Object>().map((e) => e.toString()).toList();
    return SessionInfo(
      active: j['active'] == true,
      id: j['id']?.toString(),
      label: parts.isEmpty ? null : parts.join(' · '),
      startedAt: asDate(j['startedAt']),
    );
  }
}

class Telemetry {
  const Telemetry({
    required this.t,
    required this.cells,
    this.packVoltage,
    this.packCurrent,
    this.packPower,
    this.ahSession,
    this.whSession,
    this.soc,
    this.vMin,
    this.vMax,
    this.vDelta,
    this.minCell,
    this.maxCell,
    this.tMin,
    this.tMax,
    this.tAvg,
    this.tMinSensor,
    this.tMaxSensor,
    this.overall = Level.waiting,
    this.params = const {},
    this.bmsTripped = false,
    this.tripSource,
    this.link,
    this.session,
  });

  final DateTime t;
  final List<Cell> cells;
  final double? packVoltage;
  final double? packCurrent;
  final double? packPower;
  final double? ahSession;
  final double? whSession;
  final double? soc;
  final double? vMin;
  final double? vMax;
  final double? vDelta;
  final int? minCell;
  final int? maxCell;
  final double? tMin;
  final double? tMax;
  final double? tAvg;
  final int? tMinSensor;
  final int? tMaxSensor;
  final Level overall;
  final Map<String, ParamStatus> params;
  final bool bmsTripped;
  final String? tripSource;
  final LinkState? link;
  final SessionInfo? session;

  double? get tDelta => (tMax != null && tMin != null) ? tMax! - tMin! : null;

  factory Telemetry.fromJson(Map<String, dynamic> j) {
    final pack = asMap(j['pack']);
    final v = asMap(j['voltage']);
    final temp = asMap(j['temp']);
    final status = asMap(j['status']);
    final params = asMap(status['parameters']);
    return Telemetry(
      t: asDate(j['tServerMs']) ?? DateTime.now(),
      cells: (j['cells'] as List? ?? const []).map((c) => Cell.fromJson(asMap(c))).toList(),
      packVoltage: asDouble(pack['voltage']),
      packCurrent: asDouble(pack['current']),
      packPower: asDouble(pack['power']),
      ahSession: asDouble(pack['ahSession']),
      whSession: asDouble(pack['whSession']),
      soc: asDouble(pack['socIndicative']),
      vMin: asDouble(v['min']),
      vMax: asDouble(v['max']),
      vDelta: asDouble(v['delta']),
      minCell: asInt(v['minCell']),
      maxCell: asInt(v['maxCell']),
      tMin: asDouble(temp['min']),
      tMax: asDouble(temp['max']),
      tAvg: asDouble(temp['avg']),
      tMinSensor: asInt(temp['minSensor']),
      tMaxSensor: asInt(temp['maxSensor']),
      overall: levelOf(status['overall']?.toString()),
      params: params.map((k, p) => MapEntry(k, ParamStatus.fromJson(asMap(p)))),
      bmsTripped: status['bmsTripped'] == true,
      tripSource: status['tripSource']?.toString(),
      link: j['link'] == null ? null : LinkState.fromJson(asMap(j['link'])),
      session: j['session'] == null ? null : SessionInfo.fromJson(asMap(j['session'])),
    );
  }
}

class ProtectionEvent {
  const ProtectionEvent({
    required this.id,
    required this.type,
    required this.parameter,
    this.target,
    this.actual,
    this.unit,
    this.tStart,
    this.tEnd,
    this.acknowledged = false,
  });

  final String id;
  final String type;
  final String parameter;
  final String? target;
  final double? actual;
  final String? unit;
  final DateTime? tStart;
  final DateTime? tEnd;
  final bool acknowledged;

  bool get isTrip => type == 'BMS_TRIP';
  bool get active => tEnd == null;

  factory ProtectionEvent.fromJson(Map<String, dynamic> j) => ProtectionEvent(
        id: j['id']?.toString() ?? '',
        type: j['type']?.toString() ?? 'ALARM',
        parameter: j['parameter']?.toString() ?? '',
        target: j['target']?.toString(),
        actual: asDouble(j['actual']),
        unit: j['unit']?.toString(),
        tStart: asDate(j['tStart']),
        tEnd: asDate(j['tEnd']),
        acknowledged: j['acknowledged'] == true,
      );
}

/// Parameter proteksi, label sama dengan dashboard web (public/js/ui.js).
class ParamInfo {
  const ParamInfo(this.name, this.short, this.unit, this.digits);
  final String name;
  final String short;
  final String unit;
  final int digits;
}

const params = <String, ParamInfo>{
  'ov': ParamInfo('Tegangan Tinggi', 'OV', 'V', 3),
  'uv': ParamInfo('Tegangan Rendah', 'UV', 'V', 3),
  'oc': ParamInfo('Arus Berlebih', 'OC', 'A', 2),
  'ot': ParamInfo('Suhu Tinggi', 'OT', '°C', 1),
};

/// "sel1" -> "Sel 1", "sensor4" -> "Sensor 4", "pack" -> "Pack".
String prettyTarget(String? t) {
  if (t == null) return '';
  final m = RegExp(r'^(sel|sensor)(\d+)$', caseSensitive: false).firstMatch(t);
  if (m != null) {
    final w = m.group(1)!;
    return '${w[0].toUpperCase()}${w.substring(1)} ${m.group(2)}';
  }
  return t.toLowerCase() == 'pack' ? 'Pack' : t;
}

/// Status satu sel terhadap ambang OV/UV (sama dengan cellLevel di web).
({String text, Level level}) cellLevel(Cell c, Thresholds th) {
  final v = c.voltage;
  if (v == null) return (text: '--', level: Level.waiting);
  if (!c.voltageValid) return (text: 'Tidak valid', level: Level.warning);
  if (v >= th.cellOverVoltage) return (text: 'Tinggi', level: Level.alarm);
  if (v <= th.cellUnderVoltage) return (text: 'Rendah', level: Level.alarm);
  final band = th.span * (1 - th.warningRatio);
  if (v >= th.cellOverVoltage - band || v <= th.cellUnderVoltage + band) {
    return (text: 'Perhatian', level: Level.warning);
  }
  return (text: 'Normal', level: Level.normal);
}

/// Posisi tegangan antara UV (0) dan OV (1).
double cellFill(double? v, Thresholds th) {
  if (v == null) return 0;
  return ((v - th.cellUnderVoltage) / th.span).clamp(0.02, 1.0);
}

/// Kedekatan ke batas 0–1 (sama dengan closeness() di web): tegangan
/// diukur terhadap rentang kerja UV..OV, arus & suhu terhadap batasnya.
double closeness(String key, ParamStatus? p, Thresholds th) {
  final a = p?.actual;
  if (a == null) return 0;
  final double r;
  if (key == 'ov') {
    r = (a - th.cellUnderVoltage) / th.span;
  } else if (key == 'uv') {
    r = (th.cellOverVoltage - a) / th.span;
  } else {
    final lim = p?.threshold;
    r = (lim == null || lim == 0) ? 0 : a.abs() / lim;
  }
  return r.clamp(0.0, 1.0);
}
