import { describe, expect, it } from 'vitest';

import { escapeHtml, html, rawHtml } from '../../src/lib/html';

describe('html helpers', () => {
  it('escapes interpolated values', () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;');
    expect(escapeHtml(null)).toBe('');
    const name = '<img src=x onerror=alert(1)>';
    expect(html`<p>${name}</p>`.toString()).toBe('<p>&lt;img src=x onerror=alert(1)&gt;</p>');
  });

  it('nests trusted fragments and arrays', () => {
    const items = ['a<b', 'c'].map((item) => html`<li>${item}</li>`);
    expect(html`<ul>${items}</ul>${rawHtml('<hr>')}`.toString()).toBe('<ul><li>a&lt;b</li><li>c</li></ul><hr>');
  });
});
