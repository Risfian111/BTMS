import 'package:flutter/material.dart';

import '../core/controller.dart';
import '../core/format.dart';
import '../ui/theme.dart';
import '../ui/time_chart.dart';
import '../ui/widgets.dart';

/// Ramp sekuensial oranye (dingin -> panas), sama dengan halaman Termal web.
const _ramp = [Color(0xFFFDE3D3), Color(0xFFF9A46F), Color(0xFFF47230), Color(0xFFC2490F), Color(0xFF7C2A06)];

Color _heat(double f) {
  final x = f.clamp(0.0, 1.0) * (_ramp.length - 1);
  final i = x.floor().clamp(0, _ramp.length - 2);
  return Color.lerp(_ramp[i], _ramp[i + 1], x - i)!;
}

class ThermalPage extends StatefulWidget {
  const ThermalPage({super.key, required this.c});

  final BtmsController c;

  @override
  State<ThermalPage> createState() => _ThermalPageState();
}

class _ThermalPageState extends State<ThermalPage> {
  int windowMs = 300000;
  final hidden = <int>{};

  static const _scaleLo = 20.0;

  @override
  Widget build(BuildContext context) {
    final c = widget.c;
    final d = c.telemetry;
    if (d == null) return const PageList(children: [AppCard(child: EmptyNote('Menunggu data suhu'))]);
    final p = context.pal;
    final n = c.cellCount;
    final limit = c.th.overTemperature;
    final margin = d.tMax == null ? null : limit - d.tMax!;

    return PageList(children: [
      TwoCol(children: [
        KpiTile(label: 'Suhu maks', value: num(d.tMax, 1), unit: '°C', icon: Icons.local_fire_department_rounded, color: p.series[1], footer: Text('Sensor ${d.tMaxSensor ?? '--'}')),
        KpiTile(label: 'Suhu min', value: num(d.tMin, 1), unit: '°C', icon: Icons.ac_unit_rounded, color: p.series[0], footer: Text('Sensor ${d.tMinSensor ?? '--'}')),
        KpiTile(label: 'ΔT antar sel', value: num(d.tDelta, 2), unit: '°C', icon: Icons.thermostat_auto_rounded, color: p.series[2], footer: const Text('Keseragaman pendinginan')),
        KpiTile(
          label: 'Sisa ke batas',
          value: num(margin, 1),
          unit: '°C',
          icon: Icons.shield_rounded,
          color: margin == null ? p.text3 : margin <= 0 ? Palette.crit : margin < limit * (1 - c.th.warningRatio) ? Palette.warn : p.series[5],
          footer: Text('Batas ${num(limit, 0)} °C · rata ${num(d.tAvg, 1)}'),
        ),
      ]),
      AppCard(
        title: 'Peta suhu sel',
        icon: Icons.grid_on_rounded,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            for (var i = 0; i < d.cells.length; i++) ...[
              if (i > 0) const SizedBox(width: 6),
              Expanded(child: _heatTile(context, d.cells[i].index, d.cells[i].temperature, limit, d.cells[i].index == d.tMaxSensor)),
            ],
          ]),
          const SizedBox(height: 12),
          Row(children: [
            Text('${_scaleLo.toStringAsFixed(0)} °C', style: Theme.of(context).textTheme.bodySmall),
            const SizedBox(width: 8),
            Expanded(
              child: Container(
                height: 8,
                decoration: BoxDecoration(borderRadius: BorderRadius.circular(99), gradient: const LinearGradient(colors: _ramp)),
              ),
            ),
            const SizedBox(width: 8),
            Text('${limit.toStringAsFixed(0)} °C', style: Theme.of(context).textTheme.bodySmall),
          ]),
        ]),
      ),
      AppCard(
        title: 'Tren suhu sel',
        icon: Icons.show_chart_rounded,
        trailing: Seg<int>(value: windowMs, options: chartWindows, onChanged: (v) => setState(() => windowMs = v)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          TimeChart(
            series: [
              for (var i = 0; i < n; i++)
                if (!hidden.contains(i)) ChartSeries('Sel ${i + 1}', p.s(i), c.series['ct$i'] ?? const []),
            ],
            unit: '°C',
            digits: 1,
            windowMs: windowMs,
            height: 220,
            fill: false,
          ),
          const SizedBox(height: 10),
          LegendChips(
            labels: [for (var i = 0; i < n; i++) 'Sel ${i + 1}'],
            colors: [for (var i = 0; i < n; i++) p.s(i)],
            hidden: hidden,
            onToggle: (i) => setState(() => hidden.contains(i) ? hidden.remove(i) : hidden.add(i)),
          ),
        ]),
      ),
      AppCard(
        title: 'ΔT antar sel',
        icon: Icons.thermostat_auto_rounded,
        child: TimeChart(
          series: [ChartSeries('ΔT', p.s(1), c.series['dt'] ?? const [])],
          unit: '°C',
          digits: 2,
          windowMs: windowMs,
          height: 170,
        ),
      ),
    ]);
  }

  Widget _heatTile(BuildContext context, int index, double? t, double limit, bool hottest) {
    final p = context.pal;
    final f = t == null ? 0.0 : (t - _scaleLo) / (limit - _scaleLo);
    final bg = t == null ? p.surface2 : _heat(f);
    final dark = bg.computeLuminance() < .35;
    final fg = t == null ? p.text3 : dark ? Colors.white : const Color(0xFF3B1503);
    return Container(
      height: 74,
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(10),
        border: hottest ? Border.all(color: p.text, width: 1.5) : null,
      ),
      child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
        Text('S$index', style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: fg.withValues(alpha: .8))),
        const SizedBox(height: 2),
        FittedBox(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Text(num(t, 1), style: TextStyle(fontFamily: fontDisplay, fontSize: 16, fontWeight: FontWeight.w800, color: fg)),
          ),
        ),
        Text('°C', style: TextStyle(fontSize: 10, color: fg.withValues(alpha: .7))),
      ]),
    );
  }
}
