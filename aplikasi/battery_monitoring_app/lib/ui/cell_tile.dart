import 'package:flutter/material.dart';

import '../core/format.dart';
import '../core/models.dart';
import 'theme.dart';
import 'widgets.dart';

/// Kartu satu sel: tegangan, bar posisi UV..OV, dan suhu.
/// Warna bar: biru = biasa, oranye = tertinggi, ungu = terendah,
/// kuning/merah = dekat/lewat batas (sama dengan web).
class CellTile extends StatelessWidget {
  const CellTile({super.key, required this.cell, required this.th, this.isMax = false, this.isMin = false, this.detail = false, this.onTap});

  final Cell cell;
  final Thresholds th;
  final bool isMax;
  final bool isMin;
  final bool detail;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    final lvl = cellLevel(cell, th);
    final abnormal = lvl.level == Level.warning || lvl.level == Level.alarm;
    final barColor = abnormal
        ? p.level(lvl.level).fill
        : isMax
            ? p.series[1]
            : isMin
                ? p.series[6]
                : p.accent;
    final tag = isMax ? 'Maks' : isMin ? 'Min' : null;

    return AppCard(
      onTap: onTap,
      padding: EdgeInsets.all(detail ? 14 : 11),
      borderColor: abnormal ? p.level(lvl.level).fill : null,
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Text('Sel ${cell.index}', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: p.text2)),
          const Spacer(),
          // Kartu ringkas terlalu sempit untuk teks status; rinciannya ada di halaman Sel.
          if (abnormal)
            detail
                ? LevelBadge(lvl.level, text: lvl.text)
                : Icon(Icons.error_rounded, size: 16, color: p.level(lvl.level).fill, semanticLabel: lvl.text)
          else if (tag != null)
            Text(tag, style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: barColor)),
        ]),
        SizedBox(height: detail ? 8 : 4),
        BigValue(num(cell.voltage, 3), 'V', size: detail ? 24 : 17),
        SizedBox(height: detail ? 10 : 7),
        Gauge(cellFill(cell.voltage, th), color: barColor, height: detail ? 7 : 5),
        if (detail) ...[
          const SizedBox(height: 10),
          Row(children: [
            Icon(Icons.device_thermostat_rounded, size: 14, color: p.text3),
            Text(' ${num(cell.temperature, 1)} °C', style: TextStyle(fontSize: 12, color: p.text2, fontWeight: FontWeight.w600)),
            const Spacer(),
            if (cell.bmsVoltage != null) Text('BMS ${num(cell.bmsVoltage, 3)}', style: TextStyle(fontSize: 11.5, color: p.text3)),
          ]),
        ],
      ]),
    );
  }
}

/// Grid sel dengan jumlah kolom tetap.
class CellGrid extends StatelessWidget {
  const CellGrid({super.key, required this.d, required this.th, this.columns = 3, this.detail = false, this.onTap});

  final Telemetry d;
  final Thresholds th;
  final int columns;
  final bool detail;
  final ValueChanged<int>? onTap;

  @override
  Widget build(BuildContext context) {
    final rows = <Widget>[];
    for (var i = 0; i < d.cells.length; i += columns) {
      rows.add(Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        for (var k = 0; k < columns; k++) ...[
          if (k > 0) const SizedBox(width: 8),
          Expanded(
            child: i + k < d.cells.length
                ? CellTile(
                    cell: d.cells[i + k],
                    th: th,
                    detail: detail,
                    isMax: d.cells[i + k].index == d.maxCell,
                    isMin: d.cells[i + k].index == d.minCell,
                    onTap: onTap == null ? null : () => onTap!(d.cells[i + k].index),
                  )
                : const SizedBox(),
          ),
        ],
      ]));
      if (i + columns < d.cells.length) rows.add(const SizedBox(height: 8));
    }
    return Column(children: rows);
  }
}

/// Keterangan warna bar sel.
class CellBarKey extends StatelessWidget {
  const CellBarKey({super.key, required this.th});

  final Thresholds th;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    return Wrap(spacing: 12, runSpacing: 6, children: [
      Text('Bar: UV ${num(th.cellUnderVoltage, 2)} → OV ${num(th.cellOverVoltage, 2)} V',
          style: TextStyle(fontSize: 11.5, color: p.text3, fontWeight: FontWeight.w500)),
      KeyDot(p.series[1], 'Tertinggi'),
      KeyDot(p.series[6], 'Terendah'),
      const KeyDot(Palette.warn, 'Dekat batas'),
      const KeyDot(Palette.crit, 'Lewat batas'),
    ]);
  }
}
