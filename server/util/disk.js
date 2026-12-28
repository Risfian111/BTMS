'use strict';

const fs = require('fs');

/** Ruang kosong pada disk yang memuat folder, atau null bila tidak dapat dibaca. */
function freeBytes(dir) {
  try {
    const { bavail, bsize } = fs.statfsSync(dir);
    return bavail * bsize;
  } catch { return null; }
}

module.exports = { freeBytes };
