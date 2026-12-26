import 'package:flutter/material.dart';

import '../core/controller.dart';
import '../core/format.dart';
import '../core/models.dart';
import '../ui/theme.dart';
import '../ui/time_chart.dart';
import '../ui/widgets.dart';

class PowerPage extends StatefulWidget {
  const PowerPage({super.key, required this.c});

  final BtmsController c;

  @override
  State<PowerPage> createState() => _PowerPageState();
}

class _PowerPageState extends State<PowerPage> {
  int windowMs = 300000;

  @override
  Widget build(BuildContext context) {
    final c = widget.c;
    final d = c.telemetry;
    if (d == null) return const PageList(children: [AppCard(child: EmptyNote('Menunggu data daya'))]);
    final p = context.pal;
    final inSession = c.session.active;

    Widget chart(String title, IconData icon, String key, String unit, int digits, int slot) => AppCard(
          title: title,
          icon: icon,
          child: TimeChart(
            series: [ChartSeries(title, p.s(slot), c.series[key] ?? const [])],
            unit: unit,
            digits: digits,
            windowMs: windowMs,
            height: 170,
          ),
        );

    return PageList(children: [
      TwoCol(children: [
        KpiTile(label: 'Tegangan pack', value: num(d.packVoltage, 2), unit: 'V', icon: Icons.battery_charging_full_rounded, color: p.s(0)),
        KpiTile(
          label: methodLabels[d.method] ?? 'Arus',
          value: num(d.packCurrent, 2),
          unit: 'A',
          icon: Icons.swap_vert_rounded,
          color: p.s(2),
          footer: Text('Arus utama · ${directionLabel(d.direction)}'),
        ),
        KpiTile(label: 'Daya', value: num(d.packPower, 1), unit: 'W', icon: Icons.bolt_rounded, color: p.s(1)),
        KpiTile(label: 'SOC (indikatif)', value: num(d.soc, 0), unit: '%', icon: Icons.battery_5_bar_rounded, color: p.s(5)),
      ]),
      AppCard(
        title: 'Arus per sensor',
        icon: Icons.compare_arrows_rounded,
        child: Column(children: [
          InfoRow('INA226 EST', '${num(d.estimatedCurrent, 2)} A'),
          InfoRow('JK BMS', '${num(d.jkCurrent, 2)} A'),
          InfoRow('INA226 mentah', '${num(d.rawCurrent, 2)} A', valueColor: p.text2),
        ]),
      ),
      AppCard(
        title: 'Energi sesi',
        icon: Icons.electric_meter_rounded,
        child: inSession
            ? Row(children: [
                Expanded(child: _stat(context, 'Muatan', num(d.ahSession, 3), 'Ah')),
                Container(width: 1, height: 40, color: p.border),
                Expanded(child: _stat(context, 'Energi', num(d.whSession, 2), 'Wh')),
              ])
            : Text('Ah dan Wh dihitung saat sesi uji berjalan. Mulai sesi dari dashboard web.',
                style: TextStyle(color: p.text3, fontSize: 13)),
      ),
      Align(
        alignment: Alignment.centerRight,
        child: Seg<int>(value: windowMs, options: chartWindows, onChanged: (v) => setState(() => windowMs = v)),
      ),
      chart('Tegangan', Icons.battery_charging_full_rounded, 'pv', 'V', 2, 0),
      chart('Arus', Icons.swap_vert_rounded, 'pi', 'A', 2, 2),
      chart('Daya', Icons.bolt_rounded, 'pw', 'W', 1, 1),
      if (inSession) chart('Energi', Icons.electric_meter_rounded, 'wh', 'Wh', 2, 3),
    ]);
  }

  Widget _stat(BuildContext context, String label, String value, String unit) {
    return Column(children: [
      Text(label, style: Theme.of(context).textTheme.labelMedium),
      const SizedBox(height: 4),
      BigValue(value, unit, size: 22),
    ]);
  }
}
