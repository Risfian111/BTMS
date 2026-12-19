import 'package:flutter/material.dart';

import '../core/controller.dart';
import '../core/format.dart';
import '../core/models.dart';
import '../ui/cell_tile.dart';
import '../ui/theme.dart';
import '../ui/time_chart.dart';
import '../ui/widgets.dart';

class CellsPage extends StatefulWidget {
  const CellsPage({super.key, required this.c});

  final BtmsController c;

  @override
  State<CellsPage> createState() => _CellsPageState();
}

class _CellsPageState extends State<CellsPage> {
  int windowMs = 300000;
  final hidden = <int>{};

  /// Ketuk satu sel: tampilkan hanya sel itu di tren; ketuk lagi untuk semua.
  void _focus(int index) {
    final n = widget.c.cellCount;
    final only = {for (var i = 0; i < n; i++) if (i != index - 1) i};
    setState(() {
      if (hidden.length == only.length && hidden.containsAll(only)) {
        hidden.clear();
      } else {
        hidden
          ..clear()
          ..addAll(only);
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = widget.c;
    final d = c.telemetry;
    if (d == null) return const PageList(children: [AppCard(child: EmptyNote('Menunggu data sel'))]);
    final p = context.pal;
    final n = c.cellCount;
    final dvMv = d.vDelta == null ? null : d.vDelta! * 1000;

    return PageList(children: [
      TwoCol(children: [
        KpiTile(label: 'Tertinggi', value: num(d.vMax, 3), unit: 'V', icon: Icons.arrow_upward_rounded, color: p.series[1], footer: Text('Sel ${d.maxCell ?? '--'}')),
        KpiTile(label: 'Terendah', value: num(d.vMin, 3), unit: 'V', icon: Icons.arrow_downward_rounded, color: p.series[6], footer: Text('Sel ${d.minCell ?? '--'}')),
      ]),
      AppCard(
        title: 'Selisih antar sel',
        icon: Icons.unfold_more_rounded,
        trailing: BigValue(num(dvMv, 0), 'mV', size: 18),
        child: _Deviation(cells: d.cells, color: p.accent),
      ),
      AppCard(
        title: 'Tegangan per sel',
        icon: Icons.grid_view_rounded,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          CellGrid(d: d, th: c.th, columns: 2, detail: true, onTap: _focus),
          const SizedBox(height: 10),
          CellBarKey(th: c.th),
        ]),
      ),
      AppCard(
        title: 'Tren sel',
        icon: Icons.show_chart_rounded,
        trailing: Seg<int>(value: windowMs, options: chartWindows, onChanged: (v) => setState(() => windowMs = v)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          TimeChart(
            series: [
              for (var i = 0; i < n; i++)
                if (!hidden.contains(i)) ChartSeries('Sel ${i + 1}', p.s(i), c.series['cv$i'] ?? const []),
            ],
            unit: 'V',
            digits: 3,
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
    ]);
  }
}

/// Deviasi tiap sel dari rata-rata (mV), bar menyebar dari tengah.
class _Deviation extends StatelessWidget {
  const _Deviation({required this.cells, required this.color});

  final List<Cell> cells;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    final vs = cells.map((c) => c.voltage).whereType<double>().toList();
    if (vs.isEmpty) return const EmptyNote('Tidak ada tegangan valid');
    final avg = vs.reduce((a, b) => a + b) / vs.length;
    final devs = cells.map((c) => c.voltage == null ? null : (c.voltage! - avg) * 1000).toList();
    final maxAbs = devs.whereType<double>().fold<double>(5, (m, v) => v.abs() > m ? v.abs() : m);

    return Column(children: [
      for (var i = 0; i < cells.length; i++)
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: Row(children: [
            SizedBox(width: 44, child: Text('Sel ${cells[i].index}', style: TextStyle(fontSize: 12, color: p.text2, fontWeight: FontWeight.w600))),
            Expanded(
              child: LayoutBuilder(builder: (context, box) {
                final half = box.maxWidth / 2;
                final v = devs[i] ?? 0;
                final w = (v.abs() / maxAbs * half).clamp(2.0, half);
                return SizedBox(
                  height: 14,
                  child: Stack(children: [
                    Positioned(left: half - .5, top: 0, bottom: 0, child: Container(width: 1, color: p.border)),
                    Positioned(
                      left: v >= 0 ? half : half - w,
                      width: w,
                      top: 2,
                      bottom: 2,
                      child: Container(decoration: BoxDecoration(color: color.withValues(alpha: v >= 0 ? 1 : .55), borderRadius: BorderRadius.circular(4))),
                    ),
                  ]),
                );
              }),
            ),
            SizedBox(
              width: 58,
              child: Text(
                devs[i] == null ? '--' : '${devs[i]! >= 0 ? '+' : ''}${devs[i]!.toStringAsFixed(1)} mV',
                textAlign: TextAlign.right,
                style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, fontFeatures: [FontFeature.tabularFigures()]),
              ),
            ),
          ]),
        ),
      const SizedBox(height: 4),
      Text('Terhadap rata-rata ${avg.toStringAsFixed(3)} V', style: Theme.of(context).textTheme.bodySmall),
    ]);
  }
}
