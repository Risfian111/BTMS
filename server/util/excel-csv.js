'use strict';

// Dipertahankan untuk kompatibilitas impor lama; implementasinya di
// server/export/csv-format.js (UTF-16LE + tab, aman terhadap formula).
const { toExcelCsv } = require('../export/csv-format');

module.exports = { toExcelCsv };
