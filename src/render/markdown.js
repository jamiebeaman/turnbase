'use strict';

// A hand-rolled markdown-to-HTML converter, scoped to exactly what a legal
// document template needs and nothing more: headers, paragraphs, a single
// level of numbered lists, **bold**, and a horizontal rule. No links, no
// images, no tables, no nested lists, no code blocks — none of those
// appear in templates/ca-bc/services-agreement.md, and adding support for
// syntax nothing uses is a maintenance cost with no payoff. If a future
// template genuinely needs one of these, add it deliberately, tested,
// rather than reaching for a general-purpose markdown library — this file
// exists specifically to avoid that dependency.

const { escapeHtml } = require('./html-escape');

function renderInline(text) {
  return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

/**
 * Strips HTML comments — the one piece of syntax this parser treats
 * specially rather than letting it fall through to a paragraph. Templates
 * use these for notes aimed at whoever edits the .md file by hand (see
 * services-agreement.md's header), never meant to reach the generated
 * document. Exported separately, and not left as purely an internal step
 * of renderMarkdown, so a caller that splices its own computed content
 * into a template (contract.html.js's payment-terms block) can strip
 * comments *first* — otherwise a token mentioned in a comment (exactly
 * what this file's own header does, documenting what each placeholder
 * means) would be whichever occurrence a plain string .replace() finds
 * first, not necessarily the real one in the document body.
 */
function stripComments(markdown) {
  return markdown.replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * Converts a markdown string into an HTML string. Every placeholder token
 * (`{{...}}`) in the input is expected to already be resolved — see
 * fillPlaceholders below for why substitution happens in two different
 * places relative to this function, not both before it.
 */
function renderMarkdown(markdown) {
  const blocks = stripComments(markdown)
    .trim()
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  return blocks
    .map((block) => {
      if (/^-{3,}$/.test(block)) return '<hr>';
      if (/^###\s+/.test(block)) return `<h3>${renderInline(block.replace(/^###\s+/, ''))}</h3>`;
      if (/^##\s+/.test(block)) return `<h2>${renderInline(block.replace(/^##\s+/, ''))}</h2>`;
      if (/^#\s+/.test(block)) return `<h1>${renderInline(block.replace(/^#\s+/, ''))}</h1>`;

      const lines = block.split('\n').map((line) => line.trim());
      if (lines.every((line) => /^\d+\.\s+/.test(line))) {
        const items = lines.map((line) => `<li>${renderInline(line.replace(/^\d+\.\s+/, ''))}</li>`).join('');
        return `<ol>${items}</ol>`;
      }

      return `<p>${renderInline(lines.join(' '))}</p>`;
    })
    .join('\n');
}

/**
 * Substitutes `{{key}}` tokens directly in an HTML string (the *output* of
 * renderMarkdown, not its input) with escaped, HTML-safe text. This
 * ordering — parse first, substitute after — is deliberate and matters:
 * substituting arbitrary user-controlled text (a client's name, a scope
 * description) into the markdown *source* before parsing would let text
 * like a client literally named "# Evil" get misread as a heading, or a
 * scope description starting "1. " get misread as a list item, silently
 * restructuring the document. Substituting after parsing means the token
 * is just text content inside an already-decided HTML element — it can
 * change what the paragraph says, never what kind of element it's in.
 * Throws on an unresolved placeholder rather than silently leaving a
 * literal `{{typo}}` in a document meant for a real client.
 */
function fillPlaceholders(html, values) {
  return html.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    if (!(key in values)) {
      throw new Error(`template references unknown placeholder {{${key}}}`);
    }
    return escapeHtml(values[key] ?? '').replace(/\n/g, '<br>');
  });
}

module.exports = { renderMarkdown, fillPlaceholders, stripComments };
