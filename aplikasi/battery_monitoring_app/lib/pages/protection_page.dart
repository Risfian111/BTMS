import 'package:flutter/material.dart';

import '../core/controller.dart';
import '../core/format.dart';
import '../core/models.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';

const _icons = {
  'ov': Icons.arrow_upward_rounded,
  'uv': Icons.arrow_downward_rounded,
  'oc': Icons.bolt_rounded,
  'ot': Icons.device_thermostat_rounded,
};

class ProtectionPage extends StatefulWidget {
  const ProtectionPage({super.key, required this.c});

  final BtmsController c;

  @override
  State<ProtectionPage> createState() => _ProtectionPageState();
}

class _ProtectionPageState extends State<ProtectionPage> {
  String filter = 'all';
  final _acking = <String>{};

  @override
  Widget build(BuildContext context) {
    final c = widget.c;
    final d = c.telemetry;
    final p = context.pal;
    final overall = d?.overall ?? Level.waiting;
    final alarmCount = d?.params.values.where((s) => s.level == Level.alarm).length ?? 0;
    final tripCount = c.events.where((e) => e.isTrip).length;
    final valid = d == null ? '--' : '${d.cells.where((x) => x.voltageValid).length}/${d.cells.length}';
    final heroColor = overall == Level.trip ? Palette.crit : p.level(overall).fill;

    final events = c.events.where((e) => filter == 'active' ? e.active : filter == 'trip' ? e.isTrip : true).toList();

    return PageList(children: [
      AppCard(
        child: Row(children: [
          Container(
            width: 52,
            height: 52,
            decoration: BoxDecoration(color: heroColor.withValues(alpha: .12), borderRadius: BorderRadius.circular(14)),
            child: Icon(
              overall == Level.normal ? Icons.verified_user_rounded : overall == Level.warning ? Icons.warning_rounded : overall == Level.waiting ? Icons.hourglass_empty_rounded : Icons.gpp_bad_rounded,
              color: heroColor,
              size: 28,
            ),
          ),
          const SizedBox(width: 14),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('Status sistem', style: Theme.of(context).textTheme.labelMedium),
              Text(d == null ? 'Menunggu data' : levelLabel(overall),
                  style: TextStyle(fontFamily: fontDisplay, fontSize: 22, fontWeight: FontWeight.w800, color: overall == Level.normal ? p.text : heroColor)),
            ]),
          ),
        ]),
      ),
      Row(children: [
        Expanded(child: _count(context, 'Alarm aktif', '$alarmCount', alarmCount > 0 ? Palette.crit : null)),
        const SizedBox(width: 8),
        Expanded(child: _count(context, 'BMS Trip', '$tripCount', tripCount > 0 ? Palette.crit : null)),
        const SizedBox(width: 8),
        Expanded(child: _count(context, 'Kanal valid', valid, null)),
      ]),
      for (final e in params.entries) _paramCard(context, e.key, e.value, d?.params[e.key]),
      AppCard(
        title: 'Riwayat event',
        icon: Icons.history_rounded,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Seg<String>(
            value: filter,
            options: const {'all': 'Semua', 'active': 'Aktif', 'trip': 'Trip'},
            onChanged: (v) => setState(() => filter = v),
          ),
          const SizedBox(height: 8),
          if (events.isEmpty)
            const EmptyNote('Tidak ada event', icon: Icons.check_circle_outline_rounded)
          else
            for (final ev in events.take(50)) _eventRow(context, ev),
        ]),
      ),
    ]);
  }

  Widget _count(BuildContext context, String label, String value, Color? color) {
    return AppCard(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(label, style: Theme.of(context).textTheme.labelMedium, maxLines: 1, overflow: TextOverflow.ellipsis),
        const SizedBox(height: 4),
        BigValue(value, '', size: 20, color: color),
      ]),
    );
  }

  Widget _paramCard(BuildContext context, String key, ParamInfo info, ParamStatus? s) {
    final p = context.pal;
    final th = widget.c.th;
    final lvl = s?.level ?? Level.normal;
    final col = lvl == Level.trip ? Palette.crit : p.level(lvl).fill;
    final close = closeness(key, s, th);
    final a = s?.actual;
    final lim = s?.threshold;
    // Sisa dalam satuan aslinya: UV dihitung ke bawah, lainnya ke atas.
    final margin = (a == null || lim == null) ? null : key == 'uv' ? a - lim : lim - a;
    final marginText = margin == null ? 'Sisa --' : margin >= 0 ? 'Sisa ${num(margin, info.digits)} ${info.unit}' : 'Lewat ${num(-margin, info.digits)} ${info.unit}';
    final limitText = lim == null ? 'Batas --' : 'Batas ${num(lim, info.digits)} ${info.unit}${s?.target != null ? ' · ${prettyTarget(s!.target)}' : ''}';

    return AppCard(
      title: info.name,
      icon: _icons[key],
      trailing: LevelBadge(lvl),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        BigValue(num(a, info.digits), info.unit, size: 26),
        const SizedBox(height: 10),
        Row(children: [
          Text('Kedekatan ke batas', style: TextStyle(fontSize: 12, color: p.text3, fontWeight: FontWeight.w500)),
          const Spacer(),
          Text(a == null ? '--' : '${(close * 100).toStringAsFixed(0)}%', style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700)),
        ]),
        const SizedBox(height: 6),
        Gauge(close, color: lvl == Level.normal ? p.accent : col),
        const SizedBox(height: 8),
        Row(children: [
          Text(marginText, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: margin != null && margin < 0 ? Palette.crit : p.text2)),
          const Spacer(),
          Flexible(child: Text(limitText, textAlign: TextAlign.right, style: TextStyle(fontSize: 12, color: p.text3), overflow: TextOverflow.ellipsis)),
        ]),
      ]),
    );
  }

  Widget _eventRow(BuildContext context, ProtectionEvent ev) {
    final p = context.pal;
    final info = params[ev.parameter];
    final acking = _acking.contains(ev.id);
    return Container(
      padding: const EdgeInsets.symmetric(vertical: 10),
      decoration: BoxDecoration(border: Border(top: BorderSide(color: p.border))),
      child: Row(children: [
        LevelBadge(ev.isTrip ? Level.trip : Level.alarm, text: ev.isTrip ? 'Trip' : 'Alarm'),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(
              '${info?.name ?? ev.parameter}${ev.target != null ? ' · ${prettyTarget(ev.target)}' : ''}',
              style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
            ),
            Text(
              '${num(ev.actual, info?.digits ?? 3)} ${ev.unit ?? info?.unit ?? ''} · ${shortDate(ev.tStart)}${ev.active ? '' : ' – ${clock(ev.tEnd)}'}',
              style: TextStyle(fontSize: 11.5, color: p.text3, fontWeight: FontWeight.w500),
            ),
          ]),
        ),
        if (ev.active)
          const Padding(padding: EdgeInsets.only(right: 6), child: LevelBadge(Level.alarm, text: 'Aktif')),
        if (ev.acknowledged)
          Icon(Icons.done_all_rounded, size: 18, color: p.text3)
        else
          TextButton(
            onPressed: acking
                ? null
                : () {
                    setState(() => _acking.add(ev.id));
                    widget.c.acknowledge(ev.id);
                  },
            child: const Text('Tandai'),
          ),
      ]),
    );
  }
}
