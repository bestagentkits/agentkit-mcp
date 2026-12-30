import type { ComponentChild, VNode } from 'preact';
import { describe, expect, it } from 'vitest';
import { markdown, safeHref } from '../src/app/swarm-markdown.js';

/** The nodes written as tags, so a test reads like the HTML a browser would hold. */
function html(node: ComponentChild): string {
  if (Array.isArray(node)) return node.map(html).join('');
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node !== 'object') return String(node).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const { type, props } = node as VNode<Record<string, unknown>>;
  const { children, ...rest } = props as { children?: ComponentChild } & Record<string, unknown>;
  const attributes = Object.entries(rest)
    .filter(([name]) => name !== 'tabIndex')
    .map(([name, value]) => ` ${name}="${value}"`)
    .join('');
  return `<${String(type)}${attributes}>${html(children)}</${String(type)}>`;
}
const render = (text: string) => html(markdown(text));
const anchor = (href: string, label: string) =>
  `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;

describe('markdown of an agent', () => {
  it('formats headings, emphasis, code, lists, quotes and tables', () => {
    expect(render('# Title')).toBe('<h3>Title</h3>');
    expect(render('a **b** *c* ~~d~~ `e <f>`')).toBe(
      '<p>a <strong>b</strong> <em>c</em> <del>d</del> <code>e &lt;f></code></p>',
    );
    expect(render('- a\n  - b\n- c')).toBe('<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>');
    expect(render('3. a\n4. b')).toBe('<ol start="3"><li>a</li><li>b</li></ol>');
    expect(render('> a\n> b')).toBe('<blockquote><p>a<br></br>b</p></blockquote>');
    expect(render('| A | B |\n|---|:-:|\n| 1 | 2 |')).toContain(
      '<th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td>',
    );
    expect(render('---')).toBe('<hr></hr>');
  });

  it('keeps a code block as written, also one that is still being written', () => {
    expect(render('```ts\nconst a = "**x**";\n```\nafter')).toBe('<pre>const a = "**x**";</pre><p>after</p>');
    expect(render('```\nhalf')).toBe('<pre>half</pre>');
  });

  it('leaves names with underscores and lone marks alone', () => {
    expect(render('file_name_here and 2 * 3 * 4')).toBe('<p>file_name_here and 2 * 3 * 4</p>');
    expect(render('a `open and **open')).toBe('<p>a `open and **open</p>');
  });

  it('links web addresses, without the punctuation of the sentence', () => {
    expect(render('See https://example.com/a.')).toBe(
      `<p>See ${anchor('https://example.com/a', 'https://example.com/a')}.</p>`,
    );
    expect(render('(https://example.com/x_(y))')).toContain('href="https://example.com/x_(y)"');
    expect(render('[the docs](http://example.com)')).toBe(`<p>${anchor('http://example.com/', 'the docs')}</p>`);
    expect(render('<https://example.com/>')).toBe(`<p>${anchor('https://example.com/', 'https://example.com/')}</p>`);
  });

  it('makes no link from any other address', () => {
    for (const address of [
      'javascript:alert(1)',
      'data:text/html,x',
      'vbscript:x',
      '//evil.test',
      '/path',
      'file:///a',
    ]) {
      expect(render(`[go](${address})`)).not.toContain('<a');
      expect(safeHref(address)).toBeNull();
    }
    expect(render('[go](javascript:alert)')).toBe('<p>go (javascript:alert)</p>');
  });

  it('never turns text into HTML and never loads an image', () => {
    const attack = '<img src=x onerror=alert(1)> <script>alert(1)</script>';
    expect(render(attack)).toBe(`<p>${attack.replace(/</g, '&lt;')}</p>`);
    const image = render('![cat](https://example.com/cat.png)');
    expect(image).not.toContain('<img');
    expect(image).toBe(`<p>${anchor('https://example.com/cat.png', 'Image: cat')}</p>`);
  });

  it('shows a table with too many cells as written', () => {
    const wide = `${'|a'.repeat(2_000)}|\n${'|-'.repeat(2_000)}|\n${'|1\n'.repeat(2_000)}`;
    expect(render(wide)).toMatch(/^<pre>\|a\|a/);
    expect(render(wide)).not.toContain('<table');
    const tall = `|a|b|\n|-|-|\n${'|1|2|\n'.repeat(600)}after`;
    expect(render(tall)).toMatch(/^<pre>\|a\|b\|/);
    expect(render(tall).endsWith('</pre><p>after</p>')).toBe(true);
    expect(render('|a|\n|-|\n|1|')).toContain('<table');
  });

  it('counts the cells of all tables of one text together, also of those in lists and quotes', () => {
    const table = `|a|b|\n|-|-|\n${'|1|2|\n'.repeat(299)}`;
    const both = render(`${table}\n> ${table.trim().replaceAll('\n', '\n> ')}`);
    expect(both.match(/<table/g)).toHaveLength(1);
    expect(both).toContain('<blockquote><pre>|a|b|');
    // Each message has its own cells.
    expect(render(table)).toContain('<table');
  });

  it('stays quick on long runs of marks', () => {
    const started = Date.now();
    for (const piece of ['*', '_a ', '[', '[a](', '`', '<', '~~a ', '> ', '- ', '|', 'http://', '(https://a ']) {
      render(piece.repeat(Math.floor(32_000 / piece.length)));
    }
    const spaces = ' '.repeat(32_000);
    for (const text of [`|\n${spaces}x`, `- ${spaces}\u2028x`, `# ${spaces}\u2028x`, `${'- '.repeat(16_000)}x`]) {
      render(text);
    }
    render(`[a](${'x '.repeat(900)})`.repeat(17));
    render(`${'  '.repeat(400)}- deep`);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
