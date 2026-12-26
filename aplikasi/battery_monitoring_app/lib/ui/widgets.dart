import 'package:flutter/material.dart';

import '../core/models.dart';
import 'theme.dart';

/// Kartu putih dengan judul kecil, padanan .card di web.
class AppCard extends StatelessWidget {
  const AppCard({
    super.key,
    this.title,
    this.icon,
    this.trailing,
    required this.child,
    this.padding = const EdgeInsets.all(16),
    this.onTap,
    this.borderColor,
  });

  final String? title;
  final IconData? icon;
  final Widget? trailing;
  final Widget child;
  final EdgeInsets padding;
  final VoidCallback? onTap;
  final Color? borderColor;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    return Material(
      color: p.surface,
      borderRadius: BorderRadius.circular(16),
      child: InkWell(
        borderRadius: BorderRadius.circular(16),
        onTap: onTap,
        child: Container(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: borderColor ?? p.border, width: borderColor == null ? 1 : 1.5),
          ),
          padding: padding,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              if (title != null) ...[
                Row(children: [
                  if (icon != null) ...[Icon(icon, size: 18, color: p.text2), const SizedBox(width: 8)],
                  Expanded(child: Text(title!, style: Theme.of(context).textTheme.titleMedium)),
                  ?trailing,
                ]),
                const SizedBox(height: 12),
              ],
              child,
            ],
          ),
        ),
      ),
    );
  }
}

/// Lencana status kecil (Normal / Perhatian / Alarm / BMS Trip).
class LevelBadge extends StatelessWidget {
  const LevelBadge(this.level, {super.key, this.text});

  final Level level;
  final String? text;

  @override
  Widget build(BuildContext context) {
    final c = context.pal.level(level);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(color: c.soft, borderRadius: BorderRadius.circular(99)),
      child: Text(
        text ?? levelLabel(level),
        style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700, color: c.ink),
      ),
    );
  }
}

/// Pil status di app bar (koneksi / sistem).
class StatusPill extends StatelessWidget {
  const StatusPill({super.key, required this.icon, required this.text, required this.level});

  final IconData icon;
  final String text;
  final Level level;

  @override
  Widget build(BuildContext context) {
    final c = context.pal.level(level);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(color: c.soft, borderRadius: BorderRadius.circular(99)),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        Icon(icon, size: 15, color: c.ink),
        const SizedBox(width: 5),
        Text(text, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: c.ink)),
      ]),
    );
  }
}

/// Angka besar + satuan kecil, padanan .kpi strong/small.
class BigValue extends StatelessWidget {
  const BigValue(this.value, this.unit, {super.key, this.size = 26, this.color});

  final String value;
  final String unit;
  final double size;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    return Text.rich(
      TextSpan(children: [
        TextSpan(
          text: value,
          style: TextStyle(
            fontFamily: fontDisplay,
            fontSize: size,
            fontWeight: FontWeight.w800,
            letterSpacing: -.5,
            color: color ?? p.text,
            fontFeatures: const [FontFeature.tabularFigures()],
          ),
        ),
        if (unit.isNotEmpty)
          TextSpan(
            text: ' $unit',
            style: TextStyle(fontSize: size * .5, fontWeight: FontWeight.w600, color: p.text3),
          ),
      ]),
      maxLines: 1,
      overflow: TextOverflow.fade,
      softWrap: false,
    );
  }
}

/// Kartu KPI kecil; bisa dipilih untuk mengganti chart utama.
class KpiTile extends StatelessWidget {
  const KpiTile({
    super.key,
    required this.label,
    required this.value,
    required this.unit,
    required this.icon,
    required this.color,
    this.selected = false,
    this.onTap,
    this.footer,
  });

  final String label;
  final String value;
  final String unit;
  final IconData icon;
  final Color color;
  final bool selected;
  final VoidCallback? onTap;
  final Widget? footer;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    return AppCard(
      onTap: onTap,
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      borderColor: selected ? color : null,
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Container(
            width: 28,
            height: 28,
            decoration: BoxDecoration(color: color.withValues(alpha: .12), borderRadius: BorderRadius.circular(8)),
            child: Icon(icon, size: 17, color: color),
          ),
          const SizedBox(width: 8),
          Expanded(child: Text(label, style: Theme.of(context).textTheme.labelMedium, maxLines: 1, overflow: TextOverflow.ellipsis)),
        ]),
        const SizedBox(height: 10),
        BigValue(value, unit, size: 22),
        if (footer != null) ...[const SizedBox(height: 6), DefaultTextStyle.merge(style: TextStyle(fontSize: 11.5, color: p.text3, fontWeight: FontWeight.w500), child: footer!)],
      ]),
    );
  }
}

/// Bar horizontal tipis (gauge kedekatan / posisi tegangan).
class Gauge extends StatelessWidget {
  const Gauge(this.fraction, {super.key, required this.color, this.height = 8});

  final double fraction;
  final Color color;
  final double height;

  @override
  Widget build(BuildContext context) {
    return ClipRRect(
      borderRadius: BorderRadius.circular(99),
      child: Container(
        height: height,
        color: context.pal.grid,
        alignment: Alignment.centerLeft,
        child: FractionallySizedBox(
          widthFactor: fraction.clamp(0.0, 1.0),
          child: Container(decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(99))),
        ),
      ),
    );
  }
}

/// Baris label kecil + nilai di kanan.
class InfoRow extends StatelessWidget {
  const InfoRow(this.label, this.value, {super.key, this.valueColor});

  final String label;
  final String value;
  final Color? valueColor;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(label, style: TextStyle(fontSize: 13, color: p.text2)),
        const SizedBox(width: 10),
        // Nilai panjang, misalnya label sesi, turun ke baris berikutnya.
        Expanded(
          child: Text(value,
              textAlign: TextAlign.right,
              style: TextStyle(
                fontSize: 13.5,
                fontWeight: FontWeight.w700,
                color: valueColor ?? p.text,
                fontFeatures: const [FontFeature.tabularFigures()],
              )),
        ),
      ]),
    );
  }
}

/// Pilihan segmen kecil (jendela waktu, metrik, filter).
class Seg<T> extends StatelessWidget {
  const Seg({super.key, required this.value, required this.options, required this.onChanged});

  final T value;
  final Map<T, String> options;
  final ValueChanged<T> onChanged;

  @override
  Widget build(BuildContext context) {
    return SegmentedButton<T>(
      showSelectedIcon: false,
      segments: [for (final e in options.entries) ButtonSegment(value: e.key, label: Text(e.value))],
      selected: {value},
      onSelectionChanged: (s) => onChanged(s.first),
    );
  }
}

/// Legenda seri yang bisa diketuk untuk sembunyikan/tampilkan.
class LegendChips extends StatelessWidget {
  const LegendChips({super.key, required this.labels, required this.colors, required this.hidden, required this.onToggle});

  final List<String> labels;
  final List<Color> colors;
  final Set<int> hidden;
  final ValueChanged<int> onToggle;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    return Wrap(spacing: 6, runSpacing: 6, children: [
      for (var i = 0; i < labels.length; i++)
        InkWell(
          borderRadius: BorderRadius.circular(99),
          onTap: () => onToggle(i),
          child: AnimatedOpacity(
            duration: const Duration(milliseconds: 150),
            opacity: hidden.contains(i) ? .4 : 1,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
              decoration: BoxDecoration(color: p.surface2, borderRadius: BorderRadius.circular(99), border: Border.all(color: p.border)),
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                Container(width: 10, height: 10, decoration: BoxDecoration(color: colors[i], borderRadius: BorderRadius.circular(3))),
                const SizedBox(width: 6),
                Text(labels[i], style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: p.text2)),
              ]),
            ),
          ),
        ),
    ]);
  }
}

/// Keterangan warna kecil (titik + teks).
class KeyDot extends StatelessWidget {
  const KeyDot(this.color, this.text, {super.key});

  final Color color;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Container(width: 9, height: 9, decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(3))),
      const SizedBox(width: 5),
      Text(text, style: TextStyle(fontSize: 11.5, color: context.pal.text3, fontWeight: FontWeight.w500)),
    ]);
  }
}

/// Placeholder saat data belum datang.
class EmptyNote extends StatelessWidget {
  const EmptyNote(this.text, {super.key, this.icon = Icons.hourglass_empty_rounded});

  final String text;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 28),
      child: Column(children: [
        Icon(icon, color: p.text3, size: 28),
        const SizedBox(height: 8),
        Text(text, textAlign: TextAlign.center, style: TextStyle(color: p.text3, fontWeight: FontWeight.w500)),
      ]),
    );
  }
}

/// Grid 2 kolom sederhana untuk KPI.
class TwoCol extends StatelessWidget {
  const TwoCol({super.key, required this.children, this.gap = 12});

  final List<Widget> children;
  final double gap;

  @override
  Widget build(BuildContext context) {
    final rows = <Widget>[];
    for (var i = 0; i < children.length; i += 2) {
      // Tanpa IntrinsicHeight: chart (LayoutBuilder) di dalam kartu tidak mendukungnya.
      rows.add(Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Expanded(child: children[i]),
        SizedBox(width: gap),
        Expanded(child: i + 1 < children.length ? children[i + 1] : const SizedBox()),
      ]));
      if (i + 2 < children.length) rows.add(SizedBox(height: gap));
    }
    return Column(children: rows);
  }
}

/// Daftar halaman bergulir dengan jarak standar.
class PageList extends StatelessWidget {
  const PageList({super.key, required this.children, this.onRefresh});

  final List<Widget> children;
  final Future<void> Function()? onRefresh;

  @override
  Widget build(BuildContext context) {
    final list = ListView.separated(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
      physics: const AlwaysScrollableScrollPhysics(),
      itemCount: children.length,
      separatorBuilder: (_, _) => const SizedBox(height: 12),
      itemBuilder: (_, i) => children[i],
    );
    return onRefresh == null ? list : RefreshIndicator(onRefresh: onRefresh!, child: list);
  }
}
