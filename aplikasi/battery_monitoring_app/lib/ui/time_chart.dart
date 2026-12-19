import 'dart:math' as math;

import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';

import '../core/controller.dart';
import '../core/format.dart';
import 'theme.dart';

class ChartSeries {
  const ChartSeries(this.label, this.color, this.points);
  final String label;
  final Color color;
  final List<Pt> points;
}

/// Jendela waktu yang bisa dipilih (ms), sama dengan web.
const chartWindows = <int, String>{60000: '1m', 300000: '5m', 1200000: '20m'};

/// Chart garis deret waktu live. Satu sumbu Y saja (tanpa dual axis);
/// satuan ditempel ke label tick. Sentuh untuk melihat nilai.
class TimeChart extends StatelessWidget {
  const TimeChart({
    super.key,
    required this.series,
    required this.unit,
    this.digits = 2,
    this.windowMs = 300000,
    this.height = 200,
    this.fill = true,
    this.spark = false,
    this.minY,
    this.maxY,
  });

  final List<ChartSeries> series;
  final String unit;
  final int digits;
  final int windowMs;
  final double height;
  final bool fill;
  final bool spark;
  final double? minY;
  final double? maxY;

  static const _maxSpots = 300;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    double? lastX;
    for (final s in series) {
      if (s.points.isNotEmpty) lastX = math.max(lastX ?? 0, s.points.last.x);
    }
    if (lastX == null) {
      return SizedBox(
        height: height,
        child: spark ? null : Center(child: Text('Menunggu data', style: TextStyle(color: p.text3))),
      );
    }
    final maxX = lastX;
    final minX = maxX - windowMs;

    double? lo, hi;
    final bars = <LineChartBarData>[];
    for (final s in series) {
      final pts = s.points.where((e) => e.x >= minX).toList();
      final step = math.max(1, (pts.length / _maxSpots).ceil());
      final spots = <FlSpot>[];
      for (var i = 0; i < pts.length; i += step) {
        final y = pts[i].y;
        if (y == null || !y.isFinite) {
          spots.add(FlSpot.nullSpot);
          continue;
        }
        lo = lo == null ? y : math.min(lo, y);
        hi = hi == null ? y : math.max(hi, y);
        spots.add(FlSpot(pts[i].x, y));
      }
      bars.add(LineChartBarData(
        spots: spots,
        color: s.color,
        barWidth: spark ? 1.8 : 2,
        isCurved: true,
        curveSmoothness: .2,
        preventCurveOverShooting: true,
        isStrokeCapRound: true,
        dotData: const FlDotData(show: false),
        belowBarData: BarAreaData(
          show: fill,
          gradient: LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [s.color.withValues(alpha: .22), s.color.withValues(alpha: 0)],
          ),
        ),
      ));
    }

    // Rentang Y dengan sedikit ruang; hindari garis datar di tepi.
    var yMin = minY ?? lo ?? 0;
    var yMax = maxY ?? hi ?? 1;
    if (yMax - yMin < 1e-6) {
      final pad = yMax.abs() * .02 + .01;
      yMin -= pad;
      yMax += pad;
    } else if (minY == null || maxY == null) {
      final pad = (yMax - yMin) * .12;
      if (minY == null) yMin -= pad;
      if (maxY == null) yMax += pad;
    }

    final labelStyle = TextStyle(fontSize: 10.5, color: p.text3, fontWeight: FontWeight.w500, fontFeatures: const [FontFeature.tabularFigures()]);
    final yInterval = _niceStep((yMax - yMin) / 4);
    final yDigits = yInterval >= 1 ? 0 : yInterval >= .1 ? 1 : yInterval >= .01 ? 2 : 3;
    // Lebar kolom label Y mengikuti teks terpanjang supaya tidak terpotong ke baris baru.
    final longest = [yMin, yMax].map((v) => '${v.toStringAsFixed(yDigits)} $unit'.length).reduce(math.max);
    final yReserved = (longest * 6.6 + 10).clamp(36.0, 84.0);

    return SizedBox(
      height: height,
      child: LineChart(
        duration: Duration.zero,
        LineChartData(
          minX: minX,
          maxX: maxX,
          minY: yMin,
          maxY: yMax,
          clipData: const FlClipData.all(),
          lineBarsData: bars,
          borderData: FlBorderData(show: false),
          gridData: FlGridData(
            show: !spark,
            drawVerticalLine: false,
            horizontalInterval: yInterval,
            getDrawingHorizontalLine: (_) => FlLine(color: p.grid, strokeWidth: 1),
          ),
          titlesData: spark
              ? const FlTitlesData(show: false)
              : FlTitlesData(
                  topTitles: const AxisTitles(sideTitles: SideTitles(showTitles: false)),
                  rightTitles: const AxisTitles(sideTitles: SideTitles(showTitles: false)),
                  leftTitles: AxisTitles(
                    sideTitles: SideTitles(
                      showTitles: true,
                      reservedSize: yReserved,
                      interval: yInterval,
                      getTitlesWidget: (v, meta) {
                        if (v == meta.min || v == meta.max) return const SizedBox();
                        return SideTitleWidget(
                          axisSide: meta.axisSide,
                          space: 6,
                          child: Text('${v.toStringAsFixed(yDigits)} $unit', style: labelStyle, maxLines: 1, softWrap: false),
                        );
                      },
                    ),
                  ),
                  bottomTitles: AxisTitles(
                    sideTitles: SideTitles(
                      showTitles: true,
                      reservedSize: 24,
                      interval: windowMs / 3,
                      getTitlesWidget: (v, meta) {
                        // Label tepi kiri/kanan dilewati supaya tidak bertumpuk.
                        if (v == meta.min || v == meta.max) return const SizedBox();
                        final d = DateTime.fromMillisecondsSinceEpoch(v.toInt());
                        return SideTitleWidget(
                          axisSide: meta.axisSide,
                          space: 6,
                          child: Text(windowMs <= 120000 ? clock(d) : hm(d), style: labelStyle),
                        );
                      },
                    ),
                  ),
                ),
          lineTouchData: spark
              ? const LineTouchData(enabled: false)
              : LineTouchData(
                  handleBuiltInTouches: true,
                  getTouchedSpotIndicator: (bar, idx) => idx
                      .map((_) => TouchedSpotIndicatorData(
                            FlLine(color: p.text3.withValues(alpha: .5), strokeWidth: 1, dashArray: [3, 3]),
                            FlDotData(
                              getDotPainter: (s, _, b, _) =>
                                  FlDotCirclePainter(radius: 3.5, color: b.color ?? p.accent, strokeWidth: 2, strokeColor: p.surface),
                            ),
                          ))
                      .toList(),
                  touchTooltipData: LineTouchTooltipData(
                    getTooltipColor: (_) => p.text.withValues(alpha: .92),
                    tooltipRoundedRadius: 8,
                    fitInsideHorizontally: true,
                    fitInsideVertically: true,
                    maxContentWidth: 160,
                    getTooltipItems: (spots) => [
                      for (var i = 0; i < spots.length; i++)
                        LineTooltipItem(
                          '${i == 0 ? '${clock(DateTime.fromMillisecondsSinceEpoch(spots[i].x.toInt()))}\n' : ''}'
                          '${series[spots[i].barIndex].label}: ${spots[i].y.toStringAsFixed(digits)} $unit',
                          TextStyle(color: p.surface, fontSize: 11.5, fontWeight: FontWeight.w600, height: 1.4),
                        ),
                    ],
                  ),
                ),
        ),
      ),
    );
  }

  static double _niceStep(double raw) {
    if (raw <= 0 || !raw.isFinite) return 1;
    final mag = math.pow(10, (math.log(raw) / math.ln10).floor()).toDouble();
    final n = raw / mag;
    final f = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
    return f * mag;
  }
}
