import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'core/controller.dart';
import 'core/settings.dart';
import 'pages/shell.dart';
import 'ui/theme.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final settings = await AppSettings.load();
  SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
  runApp(BtmsApp(settings: settings, controller: BtmsController()));
}

class BtmsApp extends StatefulWidget {
  const BtmsApp({super.key, required this.settings, required this.controller, this.autoConnect = true});

  final AppSettings settings;
  final BtmsController controller;
  final bool autoConnect;

  @override
  State<BtmsApp> createState() => _BtmsAppState();
}

class _BtmsAppState extends State<BtmsApp> {
  @override
  void initState() {
    super.initState();
    widget.settings.addListener(_onSettings);
    _apply();
  }

  void _apply() {
    widget.controller.alertsOn = widget.settings.alertsOn;
    if (widget.autoConnect && widget.settings.hasServer) widget.controller.connect(widget.settings.serverUrl);
  }

  void _onSettings() => setState(_apply);

  @override
  void dispose() {
    widget.settings.removeListener(_onSettings);
    widget.controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'BTMS Monitor',
      debugShowCheckedModeBanner: false,
      theme: buildTheme(Brightness.light),
      darkTheme: buildTheme(Brightness.dark),
      themeMode: widget.settings.themeMode,
      home: Shell(controller: widget.controller, settings: widget.settings),
    );
  }
}
