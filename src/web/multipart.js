'use strict';

// A hand-rolled multipart/form-data parser — no dependency, matching
// everything else here. The one rule that matters throughout: nothing gets
// decoded to a JS string until it's known to be a text field, never file
// content. File bytes can be anything, including sequences that would
// corrupt or misdecode under a lossy string conversion; every step before
// that point operates on Buffer slices only.
//
// Verified against a real browser-shaped body (Node's own fetch +
// FormData, captured on a throwaway http.Server) rather than a hand-built
// approximation of the format — including a byte-exact round-trip of
// random binary content with a fake boundary-like string deliberately
// embedded inside it, to make sure boundary-splitting doesn't get fooled
// by content that merely resembles a delimiter.

/** Extracts the boundary value from a Content-Type header. Case matters for
 *  the boundary itself (unlike the "multipart/form-data" token), so this
 *  takes the header as-is — don't pass a lowercased copy in. */
function parseContentTypeBoundary(contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!match) return null;
  return (match[1] || match[2]).trim();
}

/**
 * Parses a full multipart/form-data body already read into memory.
 * Returns { fields: {name: string}, files: [{name, filename, mimeType, data: Buffer}] }.
 * Malformed individual parts are skipped rather than thrown on — one bad
 * part (a client oddity, a truncated upload) shouldn't take down parsing
 * of everything else in the same request.
 */
function parseMultipart(buffer, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];

  const boundaryPositions = [];
  let searchStart = 0;
  while (true) {
    const idx = buffer.indexOf(delimiter, searchStart);
    if (idx === -1) break;
    boundaryPositions.push(idx);
    searchStart = idx + delimiter.length;
  }

  // Every real part sits between one delimiter and the next; the final
  // delimiter occurrence is the closing "--boundary--" marker, which ends
  // the last part but never starts one of its own.
  for (let i = 0; i < boundaryPositions.length - 1; i++) {
    let part = buffer.subarray(boundaryPositions[i] + delimiter.length, boundaryPositions[i + 1]);

    // A part opens with the CRLF that ends the delimiter line, and closes
    // with the CRLF that precedes the next delimiter — neither belongs to
    // the part's own content.
    if (part[0] === 0x0d && part[1] === 0x0a) part = part.subarray(2);
    if (part[part.length - 2] === 0x0d && part[part.length - 1] === 0x0a) {
      part = part.subarray(0, part.length - 2);
    }

    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headerText = part.subarray(0, headerEnd).toString('utf8'); // headers are always plain text
    const body = part.subarray(headerEnd + 4);

    const dispositionMatch = headerText.match(/Content-Disposition:\s*form-data;([^\r\n]*)/i);
    if (!dispositionMatch) continue;
    const nameMatch = dispositionMatch[1].match(/name="([^"]*)"/);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    const filenameMatch = dispositionMatch[1].match(/filename="([^"]*)"/);

    if (filenameMatch) {
      const typeMatch = headerText.match(/Content-Type:\s*([^\r\n]*)/i);
      files.push({
        name,
        filename: filenameMatch[1],
        mimeType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
        data: Buffer.from(body), // copy out of the request buffer's backing memory
      });
    } else {
      fields[name] = body.toString('utf8');
    }
  }

  return { fields, files };
}

module.exports = { parseMultipart, parseContentTypeBoundary };
