// Format angka & waktu, sama dengan public/js/format.js di dashboard web.

String num(double? v, [int digits = 2]) =>
    (v == null || !v.isFinite) ? '--' : v.toStringAsFixed(digits);

String _pad(int n) => n.toString().padLeft(2, '0');

const _months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

/// "01:45:30"
String clock(DateTime? d) => d == null ? '--' : '${_pad(d.hour)}:${_pad(d.minute)}:${_pad(d.second)}';

/// "01:45"
String hm(DateTime d) => '${_pad(d.hour)}:${_pad(d.minute)}';

/// "27 Nov, 01:45"
String shortDate(DateTime? d) =>
    d == null ? '--' : '${d.day} ${_months[d.month - 1]}, ${_pad(d.hour)}:${_pad(d.minute)}';

/// Detik -> "01:23:04"
String duration(int? sec) {
  if (sec == null || sec < 0) return '--';
  return '${_pad(sec ~/ 3600)}:${_pad((sec % 3600) ~/ 60)}:${_pad(sec % 60)}';
}
