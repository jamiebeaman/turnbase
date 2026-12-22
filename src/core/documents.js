'use strict';

// Content-addressed file storage, shared by anything that stores an
// uploaded file's bytes on disk: lore.js (Phase 3) and, from Turnbase v2
// on, uploaded invoices/contracts (see invoices.js/contracts.js). Extracted
// out of lore.js rather than duplicated, since the mechanism — hash the
// bytes, name the file by that hash, skip the write if it's already there —
// has nothing lore-specific about it.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * Stores a file's bytes under `rootDir/subdir`, named by content hash —
 * re-storing identical bytes reuses the same on-disk file rather than
 * writing a duplicate, while the original filename is kept wherever the
 * caller stores its own metadata (a lore row, an invoice row), not here.
 * Returns a path relative to `rootDir`, which is what callers persist and
 * later resolve back against that same root (see lore.resolveLoreFilePath
 * and its uploaded-invoice/contract equivalents).
 *
 * `rootDir` is a parameter rather than something this file resolves for
 * itself, specifically so lore.js can keep writing under paths.loreDir
 * (unchanged, so test/lore.test.js needed no edit for this extraction)
 * while uploaded invoices/contracts write under paths.outDir instead —
 * two different roots sharing one mechanism, not one root for everything.
 */
function storeContentAddressedFile(rootDir, subdir, { data, originalFilename }) {
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  const ext = path.extname(originalFilename || '');
  const dir = path.join(rootDir, subdir);
  fs.mkdirSync(dir, { recursive: true });

  const storedName = `${hash}${ext}`;
  const fullPath = path.join(dir, storedName);
  if (!fs.existsSync(fullPath)) {
    fs.writeFileSync(fullPath, data);
  }
  return path.join(subdir, storedName);
}

module.exports = { storeContentAddressedFile };
