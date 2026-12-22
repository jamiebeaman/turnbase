'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderMarkdown, fillPlaceholders } = require('../src/render/markdown');

test('renderMarkdown: headers, a paragraph, a numbered list, and a horizontal rule', () => {
  const html = renderMarkdown(`
# Title

## Section

A plain paragraph
that spans two lines.

1. First item
2. Second item

---
`);
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<h2>Section<\/h2>/);
  assert.match(html, /<p>A plain paragraph that spans two lines\.<\/p>/);
  assert.match(html, /<ol><li>First item<\/li><li>Second item<\/li><\/ol>/);
  assert.match(html, /<hr>/);
});

test('renderMarkdown: **bold** becomes <strong>, and surrounding text is still escaped', () => {
  const html = renderMarkdown('Pay **on time** please, & thanks <for real>.');
  assert.match(html, /<p>Pay <strong>on time<\/strong> please, &amp; thanks &lt;for real&gt;\.<\/p>/);
});

test('renderMarkdown: blank lines collapse a run of them into one block boundary', () => {
  const html = renderMarkdown('First paragraph.\n\n\n\nSecond paragraph.');
  assert.equal(html, '<p>First paragraph.</p>\n<p>Second paragraph.</p>');
});

test('fillPlaceholders: substitutes escaped text and converts newlines to <br>', () => {
  const html = fillPlaceholders('<p>Hello {{name}}</p>', { name: 'O\'Brien & "Co"' });
  assert.equal(html, '<p>Hello O&#39;Brien &amp; &quot;Co&quot;</p>');

  const multiline = fillPlaceholders('<p>{{address}}</p>', { address: '123 Main St\nVictoria, BC' });
  assert.equal(multiline, '<p>123 Main St<br>Victoria, BC</p>');
});

test('renderMarkdown: strips HTML comments entirely rather than rendering them as text', () => {
  const html = renderMarkdown('<!--\n  A note for whoever edits this file.\n-->\n\n# Real Heading\n\nReal paragraph.');
  assert.equal(html, '<h1>Real Heading</h1>\n<p>Real paragraph.</p>');
  assert.ok(!html.includes('note for whoever edits'));
});

test('fillPlaceholders: throws on an unresolved placeholder rather than leaving it in the document', () => {
  assert.throws(() => fillPlaceholders('<p>{{typo}}</p>', {}), /unknown placeholder \{\{typo\}\}/);
});

test(
  'security-shaped: substituting user text AFTER parsing means it can never restructure the document, ' +
    'only change what a paragraph says',
  () => {
    // If substitution happened on the markdown SOURCE before parsing, a
    // client literally named "# Evil" would become a real heading, and
    // "1. Fake item" would become a real list item. Substituting into the
    // already-parsed HTML instead means the placeholder's surrounding
    // <p> was decided before the value was ever known — the text can only
    // ever land as inert content inside that one paragraph.
    const parsed = renderMarkdown('Client: {{clientName}}');
    const filled = fillPlaceholders(parsed, { clientName: '# Evil\n\n1. Fake item' });
    assert.equal(filled, '<p>Client: # Evil<br><br>1. Fake item</p>');
    assert.ok(!filled.includes('<h1>'));
    assert.ok(!filled.includes('<li>'));
  }
);
