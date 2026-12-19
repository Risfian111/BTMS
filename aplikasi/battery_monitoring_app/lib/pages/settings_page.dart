import 'package:flutter/material.dart';

import '../core/controller.dart';
import '../core/settings.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';

class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key, required this.settings, required this.controller});

  final AppSettings settings;
  final BtmsController controller;

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  late final TextEditingController _url = TextEditingController(text: widget.settings.serverUrl);
  String? _result;
  bool _testing = false;

  AppSettings get s => widget.settings;

  @override
  void dispose() {
    _url.dispose();
    super.dispose();
  }

  Future<void> _test() async {
    final url = AppSettings.normalizeUrl(_url.text);
    if (url.isEmpty) return;
    setState(() {
      _testing = true;
      _result = null;
    });
    final r = await BtmsController.testServer(url);
    if (!mounted) return;
    setState(() {
      _testing = false;
      _result = r;
    });
  }

  Future<void> _save() async {
    final url = AppSettings.normalizeUrl(_url.text);
    if (url.isEmpty) return;
    _url.text = url;
    FocusScope.of(context).unfocus();
    final changed = url != s.serverUrl;
    await s.setServerUrl(url);
    if (!changed) widget.controller.reconnect();
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Tersimpan · menghubungkan ulang')));
    Navigator.of(context).maybePop();
  }

  @override
  Widget build(BuildContext context) {
    final p = context.pal;
    final ok = _result != null && _result!.startsWith('Terhubung');
    return Scaffold(
      appBar: AppBar(title: const Text('Pengaturan')),
      body: ListenableBuilder(
        listenable: s,
        builder: (context, _) => PageList(children: [
          AppCard(
            title: 'Server BTMS',
            icon: Icons.dns_rounded,
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              TextField(
                controller: _url,
                keyboardType: TextInputType.url,
                autocorrect: false,
                decoration: const InputDecoration(
                  labelText: 'Alamat server',
                  hintText: '192.168.1.7:3000',
                  prefixIcon: Icon(Icons.lan_rounded),
                ),
                onSubmitted: (_) => _save(),
              ),
              const SizedBox(height: 8),
              Text('IP laptop yang menjalankan server (lihat "ipconfig"). Port bawaan 3000.',
                  style: Theme.of(context).textTheme.bodySmall),
              if (_result != null) ...[
                const SizedBox(height: 10),
                Container(
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: (ok ? Palette.good : Palette.crit).withValues(alpha: .1),
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Row(children: [
                    Icon(ok ? Icons.check_circle_rounded : Icons.error_rounded, size: 18, color: ok ? p.goodInk : p.critInk),
                    const SizedBox(width: 8),
                    Expanded(child: Text(_result!, style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: ok ? p.goodInk : p.critInk))),
                  ]),
                ),
              ],
              const SizedBox(height: 12),
              Row(children: [
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: _testing ? null : _test,
                    icon: _testing
                        ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                        : const Icon(Icons.network_check_rounded),
                    label: const Text('Tes koneksi'),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: FilledButton.icon(onPressed: _save, icon: const Icon(Icons.save_rounded), label: const Text('Simpan')),
                ),
              ]),
            ]),
          ),
          AppCard(
            title: 'Tampilan',
            icon: Icons.palette_rounded,
            child: Seg<ThemeMode>(
              value: s.themeMode,
              options: const {ThemeMode.system: 'Ikuti HP', ThemeMode.light: 'Terang', ThemeMode.dark: 'Gelap'},
              onChanged: s.setThemeMode,
            ),
          ),
          AppCard(
            padding: const EdgeInsets.fromLTRB(16, 6, 8, 6),
            child: SwitchListTile(
              contentPadding: EdgeInsets.zero,
              value: s.alertsOn,
              onChanged: s.setAlerts,
              title: const Text('Getar & bunyi saat alarm', style: TextStyle(fontWeight: FontWeight.w600)),
              subtitle: Text('Saat status naik ke Alarm atau BMS Trip', style: Theme.of(context).textTheme.bodySmall),
            ),
          ),
          AppCard(
            title: 'Cara menghubungkan',
            icon: Icons.help_outline_rounded,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              for (final t in const [
                'Jalankan server BTMS di laptop (npm start).',
                'Sambungkan HP ke WiFi yang sama dengan laptop.',
                'Isi IP laptop di atas, lalu Tes koneksi.',
                'Jika gagal, izinkan Node.js di Windows Firewall (jaringan Private).',
              ])
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 3),
                  child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text('•  ', style: TextStyle(color: p.text3)),
                    Expanded(child: Text(t, style: TextStyle(fontSize: 13, color: p.text2))),
                  ]),
                ),
            ]),
          ),
          Center(child: Text('BTMS Monitor 2.0', style: Theme.of(context).textTheme.bodySmall)),
        ]),
      ),
    );
  }
}
