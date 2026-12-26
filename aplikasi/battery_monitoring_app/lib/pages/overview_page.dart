import 'package:flutter/material.dart';

import '../core/controller.dart';
import '../core/format.dart';
import '../core/models.dart';
import '../ui/cell_tile.dart';
import '../ui/theme.dart';
import '../ui/time_chart.dart';
import '../ui/widgets.dart';

class _Metric {
  const _Metric(this.label, this.unit, this.digits, this.slot, this.icon, this.pick);
  final String label;
  final String unit;
  final int digits;
  final int slot;
  final IconData icon;
  final double? Function(Telemetry) pick;
}

final _metrics = <String, _Metric>{
  'pv': _Metric('Tegangan', 'V', 2, 0, Icons.battery_charging_full_rounded, (d) => d.packVoltage),
  'pi': _Metric('Arus', 'A', 2, 2, Icons.swap_vert_rounded, (d) => d.packCurrent),
  'pw': _Metric('Daya', 'W', 1, 1, Icons.bolt_rounded, (d) => d.packPower),
  'tmax': _Metric('Suhu maks', '°C', 1, 4, Icons.device_thermostat_rounded, (d) => d.tMax),
};

class OverviewPage extends StatefulWidget {
  const OverviewPage({super.key, required this.c, required this.onOpenTab});

  final BtmsController c;
  final ValueChanged<int> onOpenTab;

  @override
  State<OverviewPage> createState() => _OverviewPageState();
}

class _OverviewPageState extends State<OverviewPage> {
  String metric = 'pv';
  int windowMs = 300000;

  @override
  Widget build(BuildContext context) {
    final c = widget.c;
    final d = c.telemetry;
    if (d == null) return PageList(children: [_waiting(context)]);
    final p = context.pal;
    final m = _metrics[metric]!;

    return PageList(children: [
      _statusCard(context, d),
      TwoCol(children: [
        for (final e in _metrics.entries)
          KpiTile(
            label: e.value.label,
            value: num(e.value.pick(d), e.value.digits),
            unit: e.value.unit,
            icon: e.value.icon,
            color: p.s(e.value.slot),
            selected: metric == e.key,
            onTap: () => setState(() => metric = e.key),
            footer: TimeChart(
              series: [ChartSeries(e.value.label, p.s(e.value.slot), c.series[e.key] ?? const [])],
              unit: e.value.unit,
              windowMs: 120000,
              height: 30,
              spark: true,
            ),
          ),
      ]),
      AppCard(
        title: 'Tren ${m.label}',
        icon: Icons.show_chart_rounded,
        trailing: Seg<int>(value: windowMs, options: chartWindows, onChanged: (v) => setState(() => windowMs = v)),
        child: TimeChart(
          series: [ChartSeries(m.label, p.s(m.slot), c.series[metric] ?? const [])],
          unit: m.unit,
          digits: m.digits,
          windowMs: windowMs,
        ),
      ),
      AppCard(
        title: 'Sel',
        icon: Icons.battery_std_rounded,
        trailing: Text('ΔV ${num(d.vDelta == null ? null : d.vDelta! * 1000, 0)} mV',
            style: TextStyle(fontWeight: FontWeight.w700, color: p.text2, fontSize: 12.5)),
        onTap: () => widget.onOpenTab(1),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          CellGrid(d: d, th: c.th, onTap: (_) => widget.onOpenTab(1)),
          const SizedBox(height: 10),
          CellBarKey(th: c.th),
        ]),
      ),
      AppCard(
        title: 'Proteksi',
        icon: Icons.shield_rounded,
        onTap: () => widget.onOpenTab(4),
        child: TwoCol(gap: 8, children: [
          for (final e in params.entries) _protMini(context, e.value, d.params[e.key] ?? ParamStatus.noData),
        ]),
      ),
    ]);
  }

  Widget _waiting(BuildContext context) {
    final c = widget.c;
    return AppCard(
      child: EmptyNote(
        c.url == null
            ? 'Belum ada alamat server.\nBuka Pengaturan (ikon gir) dan isi IP laptop.'
            : c.socketConnected
                ? 'Terhubung ke server.\nMenunggu data dari perangkat…'
                : 'Menghubungkan ke ${c.url}…\nPastikan HP dan laptop di WiFi yang sama.',
        icon: c.socketConnected ? Icons.sensors_rounded : Icons.wifi_find_rounded,
      ),
    );
  }

  Widget _statusCard(BuildContext context, Telemetry d) {
    final c = widget.c;
    final p = context.pal;
    final lv = p.level(d.overall);
    final soc = d.soc;
    final socColor = soc == null ? p.text3 : soc < 20 ? Palette.crit : soc < 40 ? Palette.warn : p.accent;
    final inSession = c.session.active;

    return AppCard(
      child: Row(children: [
        SizedBox(
          width: 88,
          height: 88,
          child: Stack(alignment: Alignment.center, children: [
            SizedBox.expand(
              child: CircularProgressIndicator(
                value: (soc ?? 0) / 100,
                strokeWidth: 8,
                strokeCap: StrokeCap.round,
                backgroundColor: p.grid,
                color: socColor,
              ),
            ),
            Column(mainAxisSize: MainAxisSize.min, children: [
              BigValue(soc == null ? '--' : soc.toStringAsFixed(0), '%', size: 22),
              Text('SOC', style: TextStyle(fontSize: 10.5, color: p.text3, fontWeight: FontWeight.w600)),
            ]),
          ]),
        ),
        const SizedBox(width: 16),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Icon(
                d.overall == Level.normal
                    ? Icons.verified_user_rounded
                    : d.overall == Level.waiting
                        ? Icons.hourglass_empty_rounded
                        : Icons.warning_rounded,
                color: d.overall == Level.trip ? Palette.crit : lv.fill,
                size: 20,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(d.overallLabel,
                    style: TextStyle(fontFamily: fontDisplay, fontSize: 18, fontWeight: FontWeight.w800, color: d.overall == Level.trip ? Palette.crit : lv.ink)),
              ),
            ]),
            const SizedBox(height: 6),
            InfoRow('Arah arus', directionLabel(d.direction)),
            InfoRow('Energi sesi', inSession ? '${num(d.ahSession, 3)} Ah · ${num(d.whSession, 1)} Wh' : 'Belum ada sesi',
                valueColor: inSession ? null : p.text3),
            InfoRow('Sesi', inSession ? (c.session.label ?? c.session.id ?? 'Berjalan') : 'Tidak aktif',
                valueColor: inSession ? p.accent : p.text3),
          ]),
        ),
      ]),
    );
  }

  Widget _protMini(BuildContext context, ParamInfo info, ParamStatus s) {
    final p = context.pal;
    final lvl = s.level;
    final col = p.level(lvl);
    final icon = switch (lvl) {
      Level.normal => Icons.check_circle_rounded,
      Level.warning => Icons.error_rounded,
      Level.waiting => Icons.help_outline_rounded,
      _ => Icons.cancel_rounded,
    };
    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(color: p.surface2, borderRadius: BorderRadius.circular(10)),
      child: Row(children: [
        Icon(icon, color: lvl == Level.trip ? Palette.crit : col.fill, size: 20),
        const SizedBox(width: 8),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(info.name, style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700), maxLines: 1, overflow: TextOverflow.ellipsis),
            Text(s.actual == null ? s.label : '${num(s.actual, info.digits)} ${info.unit}', style: TextStyle(fontSize: 11.5, color: p.text3, fontWeight: FontWeight.w500)),
          ]),
        ),
      ]),
    );
  }
}
