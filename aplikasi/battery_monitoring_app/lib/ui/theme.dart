import 'package:flutter/material.dart';

import '../core/models.dart';

/// Token warna, sama dengan :root di public/css/app.css.
@immutable
class Palette extends ThemeExtension<Palette> {
  const Palette({
    required this.bg,
    required this.surface,
    required this.surface2,
    required this.border,
    required this.text,
    required this.text2,
    required this.text3,
    required this.accent,
    required this.grid,
    required this.series,
    required this.goodInk,
    required this.warnInk,
    required this.critInk,
  });

  final Color bg, surface, surface2, border, text, text2, text3, accent, grid;
  final List<Color> series; // s1..s7
  final Color goodInk, warnInk, critInk;

  static const good = Color(0xFF0AAC23);
  static const warn = Color(0xFFFBB315);
  static const crit = Color(0xFFDC3C3D);

  static const light = Palette(
    bg: Color(0xFFF4F6FA),
    surface: Color(0xFFFFFFFF),
    surface2: Color(0xFFF7F9FC),
    border: Color(0x140F172A),
    text: Color(0xFF111827),
    text2: Color(0xFF5B6474),
    text3: Color(0xFF8A93A3),
    accent: Color(0xFF257DE0),
    grid: Color(0xFFECEFF4),
    series: [
      Color(0xFF257DE0), Color(0xFFF47230), Color(0xFF00B894), Color(0xFFF2A600),
      Color(0xFFEE7FAC), Color(0xFF008A17), Color(0xFF6A4CE2),
    ],
    goodInk: Color(0xFF067A19),
    warnInk: Color(0xFF9A6200),
    critInk: Color(0xFFB42324),
  );

  static const dark = Palette(
    bg: Color(0xFF0E1014),
    surface: Color(0xFF181A1F),
    surface2: Color(0xFF1F2228),
    border: Color(0x12FFFFFF),
    text: Color(0xFFEEF0F3),
    text2: Color(0xFFA3AAB6),
    text3: Color(0xFF727A87),
    accent: Color(0xFF338CED),
    grid: Color(0xFF2A2D34),
    series: [
      Color(0xFF338CED), Color(0xFFE76624), Color(0xFF00A888), Color(0xFFD28E05),
      Color(0xFFE24D8B), Color(0xFF0AAC23), Color(0xFF9887EF),
    ],
    goodInk: Color(0xFF53C556),
    warnInk: Color(0xFFFBB315),
    critInk: Color(0xFFF27273),
  );

  /// Warna seri ke-i (6 warna pertama berulang, sama dengan seriesColor di web).
  Color s(int i) => series[i % 6];

  /// Warna isi & tinta untuk satu tingkat status.
  ({Color fill, Color ink, Color soft}) level(Level l) {
    switch (l) {
      case Level.normal:
        return (fill: good, ink: goodInk, soft: good.withValues(alpha: .12));
      case Level.warning:
        return (fill: warn, ink: warnInk, soft: warn.withValues(alpha: .16));
      case Level.alarm:
        return (fill: crit, ink: critInk, soft: crit.withValues(alpha: .12));
      case Level.trip:
        return (fill: crit, ink: Colors.white, soft: crit);
      case Level.waiting:
        return (fill: text3, ink: text2, soft: text3.withValues(alpha: .14));
    }
  }

  @override
  Palette copyWith() => this;

  @override
  Palette lerp(ThemeExtension<Palette>? other, double t) => (other is Palette && t > .5) ? other : this;
}

extension PaletteX on BuildContext {
  Palette get pal => Theme.of(this).extension<Palette>()!;
}

const fontUi = 'Inter';
const fontDisplay = 'PlusJakartaSans';

ThemeData buildTheme(Brightness b) {
  final p = b == Brightness.dark ? Palette.dark : Palette.light;
  final scheme = ColorScheme.fromSeed(seedColor: p.accent, brightness: b).copyWith(
    primary: p.accent,
    surface: p.surface,
    onSurface: p.text,
    onSurfaceVariant: p.text2,
    outline: p.border,
    outlineVariant: p.border,
  );
  final base = ThemeData(useMaterial3: true, brightness: b, colorScheme: scheme, fontFamily: fontUi);
  final tt = base.textTheme.apply(bodyColor: p.text, displayColor: p.text);
  TextStyle disp(TextStyle? s, double size, FontWeight w) =>
      (s ?? const TextStyle()).copyWith(fontFamily: fontDisplay, fontSize: size, fontWeight: w, letterSpacing: -.2);

  return base.copyWith(
    scaffoldBackgroundColor: p.bg,
    extensions: [p],
    textTheme: tt.copyWith(
      headlineMedium: disp(tt.headlineMedium, 26, FontWeight.w800),
      titleLarge: disp(tt.titleLarge, 19, FontWeight.w700),
      titleMedium: disp(tt.titleMedium, 15, FontWeight.w700),
      bodyMedium: tt.bodyMedium?.copyWith(fontSize: 14, color: p.text),
      bodySmall: tt.bodySmall?.copyWith(fontSize: 12.5, color: p.text3, fontWeight: FontWeight.w500),
      labelMedium: tt.labelMedium?.copyWith(fontSize: 12, color: p.text2, fontWeight: FontWeight.w600),
    ),
    appBarTheme: AppBarTheme(
      backgroundColor: p.bg,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      scrolledUnderElevation: 0,
      titleTextStyle: TextStyle(fontFamily: fontDisplay, fontSize: 20, fontWeight: FontWeight.w800, color: p.text),
      iconTheme: IconThemeData(color: p.text2),
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: p.surface,
      surfaceTintColor: Colors.transparent,
      indicatorColor: p.accent.withValues(alpha: .12),
      height: 66,
      labelTextStyle: WidgetStateProperty.resolveWith((s) => TextStyle(
            fontFamily: fontUi,
            fontSize: 11.5,
            fontWeight: s.contains(WidgetState.selected) ? FontWeight.w700 : FontWeight.w500,
            color: s.contains(WidgetState.selected) ? p.accent : p.text2,
          )),
      iconTheme: WidgetStateProperty.resolveWith((s) =>
          IconThemeData(size: 23, color: s.contains(WidgetState.selected) ? p.accent : p.text2)),
    ),
    dividerTheme: DividerThemeData(color: p.border, space: 1, thickness: 1),
    segmentedButtonTheme: SegmentedButtonThemeData(
      style: ButtonStyle(
        visualDensity: VisualDensity.compact,
        textStyle: const WidgetStatePropertyAll(TextStyle(fontFamily: fontUi, fontSize: 12.5, fontWeight: FontWeight.w600)),
        side: WidgetStatePropertyAll(BorderSide(color: p.border)),
        backgroundColor: WidgetStateProperty.resolveWith(
            (s) => s.contains(WidgetState.selected) ? p.accent.withValues(alpha: .12) : p.surface2),
        foregroundColor: WidgetStateProperty.resolveWith(
            (s) => s.contains(WidgetState.selected) ? p.accent : p.text2),
      ),
    ),
    snackBarTheme: SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: p.surface2,
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: p.border)),
      enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: p.border)),
    ),
  );
}
