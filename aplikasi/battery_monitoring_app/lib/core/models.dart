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
/// waiting dipakai bila status belum dapat dinilai dan tidak boleh tampak normal.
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

/// Keadaan rinci dari server, label sama dengan dashboard web (public/js/ui.js).
const stateLabels = <String, String>{
  'BMS_TRIP_CONFIRMED': 'Trip JK terkonfirmasi',
  'BMS_TRIP_INFERRED': 'Trip JK (perkiraan)',
  'SENSOR_FAULT': 'Gangguan sensor',
  'BMS_OFFLINE': 'JK BMS offline',
  'CAN_OFFLINE': 'CAN offline',
  'MQTT_OFFLINE': 'MQTT offline',
  'DATA_STALE': 'Data basi',
  'UNKNOWN': 'UNKNOWN',
};

/// Arah dari server (current.direction). Tidak pernah ditebak dari tanda angka:
/// konvensi server V1 berlawanan dengan konvensi sekarang.
String directionLabel(String? direction) => switch (direction) {
      'DISCHARGING' => 'Discharge',
      'CHARGING' => 'Charge',
      'IDLE' => 'Diam',
      'UNKNOWN' => 'Arah UNKNOWN',
      _ => '--',
    };

/// Kanal arus yang dipakai kartu utama, daya, Ah, dan Wh.
const methodLabels = <String, String>{
  'INA_EST': 'INA226 EST',
  'INA_COMPENSATED': 'INA226 terkalibrasi',
  'INA_RAW': 'INA226 mentah',
  'JK_BMS': 'JK BMS',
};

class Thresholds {
  const Thresholds({
    this.cellOverVoltage = 3.65,
    this.cellUnderVoltage = 2.5,
    this.overCurrent = 20,
    this.overTemperature = 45,
    this.warningRatio = 0.9,
    this.warnHigh,
    this.warnLow,
  });

  final double cellOverVoltage;
  final double cellUnderVoltage;
  final double overCurrent;
  final double overTemperature;
  final double warningRatio;

  /// Batas perhatian tegangan sel dari server; kosong bila server tidak mengirimnya.
  final double? warnHigh;
  final double? warnLow;

  double get span => cellOverVoltage - cellUnderVoltage;

  factory Thresholds.fromJson(Map<String, dynamic> j, [Map<String, dynamic> warning = const {}]) => Thresholds(
        cellOverVoltage: asDouble(j['cellOverVoltage']) ?? 3.65,
        cellUnderVoltage: asDouble(j['cellUnderVoltage']) ?? 2.5,
        overCurrent: asDouble(j['overCurrent']) ?? 20,
        overTemperature: asDouble(j['overTemperature']) ?? 45,
        warningRatio: asDouble(j['warningRatio']) ?? 0.9,
        warnHigh: asDouble(warning['ov']),
        warnLow: asDouble(warning['uv']),
      );
}

class BtmsConfig {
  const BtmsConfig({
    required this.cellCount,
    required this.thresholds,
    this.chemistry,
    this.configuration,
    this.capacityAh,
  });

  final int cellCount;
  final Thresholds thresholds;
  final String? chemistry;
  final String? configuration;

  /// Kapasitas efektif yang dipakai C-rate dan estimasi waktu.
  final double? capacityAh;

  factory BtmsConfig.fromJson(Map<String, dynamic> j) {
    final b = asMap(j['battery']);
    return BtmsConfig(
      cellCount: asInt(j['cellCount']) ?? asInt(b['cellCount']) ?? 6,
      thresholds: Thresholds.fromJson(asMap(j['thresholds']), asMap(j['warning'])),
      chemistry: b['chemistry']?.toString(),
      configuration: b['configuration']?.toString(),
      capacityAh: asDouble(b['effectiveCapacityAh']) ?? asDouble(b['capacityAh']),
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

/// Status satu parameter, aturannya sama dengan paramView() di web: tanpa data
/// valid tidak tampak normal, dan normal pada sebagian kanal disebutkan jumlahnya.
class ParamStatus {
  const ParamStatus({required this.level, required this.label, this.actual, this.threshold, this.target});

  static const noData = ParamStatus(level: Level.waiting, label: 'Tanpa data');

  final Level level;
  final String label;
  final double? actual;
  final double? threshold;
  final String? target;

  factory ParamStatus.fromJson(Map<String, dynamic> j) {
    final state = levelOf(j['state']?.toString());
    final actual = asDouble(j['actual']);
    final threshold = asDouble(j['threshold']);
    final target = j['target']?.toString();
    if (state != Level.alarm && (actual == null || j['hasData'] == false)) {
      return ParamStatus(level: Level.waiting, label: noData.label, threshold: threshold);
    }
    final valid = asInt(j['validCount']);
    final total = asInt(j['channelCount']);
    final partial = state == Level.normal && valid != null && total != null && valid < total;
    return ParamStatus(
      level: partial ? Level.warning : state,
      label: partial ? '$valid/$total sensor' : levelLabel(state),
      actual: actual,
      threshold: threshold,
      target: target,
    );
  }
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
    final count = asInt(m['wirewoundCount']);
    final parts = [
      count != null && count > 0 ? '$count wirewound' : m['cRate'],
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
    this.jkCurrent,
    this.rawCurrent,
    this.estimatedCurrent,
    this.direction,
    this.method,
    this.overall = Level.waiting,
    this.overallLabel = 'Menunggu',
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

  /// Arus per sensor pada konvensi sistem: discharge positif, charge negatif.
  final double? jkCurrent;
  final double? rawCurrent;
  final double? estimatedCurrent;
  final String? direction;
  final String? method;
  final Level overall;
  final String overallLabel;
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
    final current = asMap(j['current']);
    final status = asMap(j['status']);
    final params = asMap(status['parameters']);
    final state = status['state']?.toString();
    final level = state == 'UNKNOWN' ? Level.waiting : levelOf(status['overall']?.toString());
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
      jkCurrent: asDouble(current['bms']),
      rawCurrent: asDouble(current['rawNormalized']),
      estimatedCurrent: asDouble(current['compensatedNormalized']),
      direction: current['direction']?.toString(),
      method: current['method']?.toString(),
      overall: level,
      overallLabel: stateLabels[state] ?? levelLabel(level),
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
    this.severity,
    this.source,
    this.acknowledged = false,
  });

  final String id;
  final String type;
  final String? severity;
  final String? source;
  final String parameter;
  final String? target;
  final double? actual;
  final String? unit;
  final DateTime? tStart;
  final DateTime? tEnd;
  final bool acknowledged;

  bool get isTrip => type == 'BMS_TRIP';
  bool get active => tEnd == null;

  Level get level => isTrip
      ? Level.trip
      : type == 'FAULT' && severity != 'ALARM'
          ? Level.warning
          : Level.alarm;

  /// Trip hasil dugaan selalu disebut perkiraan.
  String get typeLabel => isTrip
      ? (source == 'jkbms' ? 'Trip' : 'Trip, perkiraan')
      : type == 'FAULT'
          ? 'Gangguan'
          : 'Alarm';

  String get name {
    final ntc = RegExp(r'^ntc(\d)$').firstMatch(parameter);
    return params[parameter]?.name ?? eventNames[parameter] ?? (ntc != null ? 'Sensor suhu TT0${ntc.group(1)}' : parameter);
  }

  /// Sasaran yang sudah tersirat dari nama kejadian tidak diulang.
  String get place {
    final text = target ?? '';
    return RegExp(r'^(link|can|bms|ina226|pack|TT0\d)$', caseSensitive: false).hasMatch(text) ? '' : prettyTarget(text);
  }

  String get valueText {
    final v = actual;
    if (v == null) return '';
    if (unit == 'bit') return '0x${v.toInt().toRadixString(16).toUpperCase().padLeft(8, '0')}';
    return '${v.toStringAsFixed(params[parameter]?.digits ?? 3)} ${unit == 'degC' ? '°C' : unit ?? ''}'.trim();
  }

  factory ProtectionEvent.fromJson(Map<String, dynamic> j) => ProtectionEvent(
        id: j['id']?.toString() ?? '',
        type: j['type']?.toString() ?? 'ALARM',
        parameter: j['parameter']?.toString() ?? '',
        target: j['target']?.toString(),
        actual: asDouble(j['actual']),
        unit: j['unit']?.toString(),
        tStart: asDate(j['tStart']),
        tEnd: asDate(j['tEnd']),
        severity: j['severity']?.toString(),
        source: j['source']?.toString(),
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

/// Nama kejadian selain parameter batas, sama dengan public/js/events.js.
const eventNames = <String, String>{
  'trip': 'Pemutusan oleh JK BMS',
  'bms_alarm': 'Alarm JK BMS',
  'bms_offline': 'JK BMS tidak terbaca',
  'can_offline': 'CAN terputus',
  'ina_pack': 'INA226 tidak valid',
  'cell_voltage': 'Tegangan sel tidak valid',
  'polarity_mismatch': 'Arah arus bertentangan',
  'cell_imbalance': 'Selisih tegangan sel',
  'MQTT_OFFLINE': 'MQTT terputus',
  'DATA_STALE': 'Data tidak diperbarui',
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
  if (!c.voltageValid) return (text: 'Tidak valid', level: Level.warning);
  if (v == null) return (text: '--', level: Level.waiting);
  if (v >= th.cellOverVoltage) return (text: 'Tinggi', level: Level.alarm);
  if (v <= th.cellUnderVoltage) return (text: 'Rendah', level: Level.alarm);
  final band = th.span * (1 - th.warningRatio);
  if (v >= (th.warnHigh ?? th.cellOverVoltage - band) || v <= (th.warnLow ?? th.cellUnderVoltage + band)) {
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
