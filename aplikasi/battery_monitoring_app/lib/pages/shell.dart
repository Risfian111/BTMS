import 'dart:async';

import 'package:flutter/material.dart';

import '../core/controller.dart';
import '../core/models.dart';
import '../core/settings.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';
import 'cells_page.dart';
import 'overview_page.dart';
import 'power_page.dart';
import 'protection_page.dart';
import 'settings_page.dart';
import 'thermal_page.dart';

/// Kerangka utama: app bar berstatus, banner, dan navigasi bawah 5 halaman.
class Shell extends StatefulWidget {
  const Shell({super.key, required this.controller, required this.settings});

  final BtmsController controller;
  final AppSettings settings;

  @override
  State<Shell> createState() => _ShellState();
}

class _ShellState extends State<Shell> {
  int tab = 0;
  StreamSubscription<String>? _alarmSub;

  static const _titles = ['Ringkasan', 'Sel Baterai', 'Termal', 'Daya & Energi', 'Proteksi'];

  BtmsController get c => widget.controller;

  @override
  void initState() {
    super.initState();
    _alarmSub = c.alarms.listen((msg) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(
          backgroundColor: Palette.crit,
          content: Row(children: [
            const Icon(Icons.warning_rounded, color: Colors.white),
            const SizedBox(width: 10),
            Expanded(child: Text(msg, style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w700))),
          ]),
          action: SnackBarAction(label: 'Lihat', textColor: Colors.white, onPressed: () => setState(() => tab = 4)),
          duration: const Duration(seconds: 6),
        ));
    });
    // Belum ada alamat server: langsung buka pengaturan.
    if (!widget.settings.hasServer) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _openSettings());
    }
  }

  @override
  void dispose() {
    _alarmSub?.cancel();
    super.dispose();
  }

  void _openSettings() {
    Navigator.of(context).push(MaterialPageRoute(
      builder: (_) => SettingsPage(settings: widget.settings, controller: c),
    ));
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: c,
      builder: (context, _) {
        final d = c.telemetry;
        final pages = [
          OverviewPage(c: c, onOpenTab: (i) => setState(() => tab = i)),
          CellsPage(c: c),
          ThermalPage(c: c),
          PowerPage(c: c),
          ProtectionPage(c: c),
        ];
        final alarm = d != null && d.overall.index >= Level.alarm.index;
        return Scaffold(
          appBar: AppBar(
            titleSpacing: 16,
            title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(_titles[tab]),
              Text(_subtitle(), style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: c.stale && d != null ? Palette.crit : context.pal.text3)),
            ]),
            actions: [
              _connectionPill(),
              const SizedBox(width: 4),
              IconButton(tooltip: 'Pengaturan', icon: const Icon(Icons.settings_rounded), onPressed: _openSettings),
              const SizedBox(width: 4),
            ],
          ),
          body: Column(children: [
            if (!widget.settings.hasServer) _setupBanner(),
            if (d?.bmsTripped == true) _tripBanner(d!),
            if (c.notice != null) _noticeBanner(c.notice!),
            Expanded(
              // Data basi diredupkan supaya tidak dikira masih live.
              child: AnimatedOpacity(
                duration: const Duration(milliseconds: 250),
                opacity: c.stale && d != null ? .55 : 1,
                child: IndexedStack(index: tab, children: pages),
              ),
            ),
          ]),
          bottomNavigationBar: NavigationBar(
            selectedIndex: tab,
            onDestinationSelected: (i) => setState(() => tab = i),
            destinations: [
              const NavigationDestination(icon: Icon(Icons.dashboard_outlined), selectedIcon: Icon(Icons.dashboard_rounded), label: 'Ringkasan'),
              const NavigationDestination(icon: Icon(Icons.battery_std_outlined), selectedIcon: Icon(Icons.battery_std_rounded), label: 'Sel'),
              const NavigationDestination(icon: Icon(Icons.device_thermostat_outlined), selectedIcon: Icon(Icons.device_thermostat_rounded), label: 'Termal'),
              const NavigationDestination(icon: Icon(Icons.bolt_outlined), selectedIcon: Icon(Icons.bolt_rounded), label: 'Daya'),
              NavigationDestination(
                icon: Badge(isLabelVisible: alarm, backgroundColor: Palette.crit, child: const Icon(Icons.shield_outlined)),
                selectedIcon: Badge(isLabelVisible: alarm, backgroundColor: Palette.crit, child: const Icon(Icons.shield_rounded)),
                label: 'Proteksi',
              ),
            ],
          ),
        );
      },
    );
  }

  String _subtitle() {
    final d = c.telemetry;
    if (!widget.settings.hasServer) return 'Server belum diatur';
    if (d == null) return c.socketConnected ? 'Menunggu data perangkat' : 'Menghubungkan ke ${Uri.tryParse(widget.settings.serverUrl)?.host ?? 'server'}';
    if (c.stale) {
      final s = c.secondsSinceRx;
      return s == null ? 'Data tertunda' : 'Data terakhir $s dtk lalu';
    }
    final cfg = c.config;
    if (cfg?.configuration == null) return 'Live';
    return [cfg!.chemistry, cfg.configuration, if (cfg.capacityAh != null) '${cfg.capacityAh!.toStringAsFixed(0)} Ah'].whereType<String>().join(' · ');
  }

  Widget _connectionPill() {
    final link = c.link;
    if (!widget.settings.hasServer) {
      return const StatusPill(icon: Icons.link_off_rounded, text: 'Belum diatur', level: Level.waiting);
    }
    if (!c.socketConnected) {
      return StatusPill(icon: Icons.cloud_off_rounded, text: c.everConnected ? 'Terputus' : 'Menghubungkan', level: c.everConnected ? Level.warning : Level.waiting);
    }
    if (link?.online != true) {
      return StatusPill(icon: Icons.search_rounded, text: link?.state == 'SEARCHING' ? 'Mencari alat' : 'Menunggu', level: Level.waiting);
    }
    if (c.stale) return const StatusPill(icon: Icons.schedule_rounded, text: 'Tertunda', level: Level.warning);
    final src = link!.simulated ? 'Simulasi' : link.transport == 'mqtt' ? 'MQTT' : 'Serial';
    return StatusPill(icon: Icons.sensors_rounded, text: 'Live · $src', level: Level.normal);
  }

  Widget _banner({required Color bg, required Color fg, required IconData icon, required String text, Widget? action}) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.fromLTRB(16, 0, 16, 10),
      padding: const EdgeInsets.fromLTRB(14, 10, 6, 10),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(12)),
      child: Row(children: [
        Icon(icon, color: fg, size: 20),
        const SizedBox(width: 10),
        Expanded(child: Text(text, style: TextStyle(color: fg, fontWeight: FontWeight.w600, fontSize: 13))),
        ?action,
      ]),
    );
  }

  Widget _tripBanner(Telemetry d) => _banner(
        bg: Palette.crit,
        fg: Colors.white,
        icon: Icons.power_off_rounded,
        text: 'BMS TRIP · Arus terputus (${d.tripSource == 'jkbms' ? 'dari BMS' : 'perkiraan'})',
      );

  Widget _noticeBanner(String msg) {
    final p = context.pal;
    return _banner(
      bg: p.accent.withValues(alpha: .1),
      fg: p.accent,
      icon: Icons.info_outline_rounded,
      text: msg,
      action: IconButton(visualDensity: VisualDensity.compact, icon: Icon(Icons.close_rounded, color: p.accent, size: 18), onPressed: c.dismissNotice),
    );
  }

  Widget _setupBanner() {
    final p = context.pal;
    return _banner(
      bg: p.accent.withValues(alpha: .1),
      fg: p.accent,
      icon: Icons.wifi_rounded,
      text: 'Isi alamat server (IP laptop) untuk mulai',
      action: TextButton(onPressed: _openSettings, child: const Text('Atur')),
    );
  }
}
