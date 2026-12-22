'use strict';

// Builds real multipart bodies with Node's own fetch + FormData against a
// throwaway http.Server, rather than hand-constructing the format — so
// these tests exercise the parser against what a real client actually
// sends, not against this file's own assumptions about the wire format.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { parseMultipart, parseContentTypeBoundary } = require('../src/web/multipart');

function captureMultipartBody(buildForm) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        const boundary = parseContentTypeBoundary(req.headers['content-type']);
        res.end('ok');
        server.close();
        resolve({ raw, boundary });
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', async () => {
      const port = server.address().port;
      const form = buildForm();
      try {
        await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: form });
      } catch (err) {
        reject(err);
      }
    });
  });
}

test('parseContentTypeBoundary: unquoted, quoted, and non-multipart', () => {
  assert.equal(parseContentTypeBoundary('multipart/form-data; boundary=abc123'), 'abc123');
  assert.equal(parseContentTypeBoundary('multipart/form-data; boundary="quoted-Boundary"'), 'quoted-Boundary');
  assert.equal(parseContentTypeBoundary('application/json'), null);
  assert.equal(parseContentTypeBoundary(''), null);
  assert.equal(parseContentTypeBoundary(undefined), null);
});

test('parseMultipart: fields only, no files', async () => {
  const { raw, boundary } = await captureMultipartBody(() => {
    const form = new FormData();
    form.set('kind', 'note');
    form.set('title', 'Meeting notes');
    return form;
  });
  const { fields, files } = parseMultipart(raw, boundary);
  assert.deepEqual(fields, { kind: 'note', title: 'Meeting notes' });
  assert.deepEqual(files, []);
});

test('parseMultipart: a single file plus fields', async () => {
  const { raw, boundary } = await captureMultipartBody(() => {
    const form = new FormData();
    form.set('title', 'Requirements PDF');
    form.set('file', new Blob(['file content here'], { type: 'application/pdf' }), 'reqs.pdf');
    return form;
  });
  const { fields, files } = parseMultipart(raw, boundary);
  assert.equal(fields.title, 'Requirements PDF');
  assert.equal(files.length, 1);
  assert.equal(files[0].filename, 'reqs.pdf');
  assert.equal(files[0].mimeType, 'application/pdf');
  assert.equal(files[0].data.toString(), 'file content here');
});

test('parseMultipart: multiple files under different field names', async () => {
  const { raw, boundary } = await captureMultipartBody(() => {
    const form = new FormData();
    form.set('a', new Blob(['first'], { type: 'text/plain' }), 'a.txt');
    form.set('b', new Blob(['second'], { type: 'text/plain' }), 'b.txt');
    return form;
  });
  const { files } = parseMultipart(raw, boundary);
  assert.deepEqual(
    files.map((f) => [f.name, f.filename, f.data.toString()]),
    [
      ['a', 'a.txt', 'first'],
      ['b', 'b.txt', 'second'],
    ]
  );
});

test('parseMultipart: byte-exact round trip of random binary content, including a fake embedded boundary', async () => {
  const trickyBytes = Buffer.concat([
    Buffer.from('start\r\n--not-a-real-boundary\r\n'),
    crypto.randomBytes(5000),
    Buffer.from('\r\nend'),
  ]);
  const { raw, boundary } = await captureMultipartBody(() => {
    const form = new FormData();
    form.set('file', new Blob([trickyBytes], { type: 'application/octet-stream' }), 'blob.bin');
    return form;
  });
  const { files } = parseMultipart(raw, boundary);
  assert.equal(files[0].data.length, trickyBytes.length);
  assert.equal(Buffer.compare(files[0].data, trickyBytes), 0);
});

test('parseMultipart: non-ASCII text fields decode correctly', async () => {
  const { raw, boundary } = await captureMultipartBody(() => {
    const form = new FormData();
    form.set('title', 'Café requirements — v2 (final?)');
    return form;
  });
  const { fields } = parseMultipart(raw, boundary);
  assert.equal(fields.title, 'Café requirements — v2 (final?)');
});
