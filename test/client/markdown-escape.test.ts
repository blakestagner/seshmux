// Text is escaped once, before marked: twice shows &lt; in code and breaks links, never would run HTML.
import { expect, it } from 'vitest';
import { renderMarkdown } from '../../components/Transcript/Transcript';

it('shows code and links as they were written', () => {
  expect(renderMarkdown('`a <b> && "c"`')).toContain('<code>a &lt;b&gt; &amp;&amp; &quot;c&quot;</code>');
  expect(renderMarkdown('```ts\nif (a < b) {}\n```')).toContain('<pre><code>if (a &lt; b) {}\n</code></pre>');
  expect(renderMarkdown('[x](https://a.b/?c=1&d=2)')).toContain('href="https://a.b/?c=1&amp;d=2"');
});

it('never lets HTML of a message through', () => {
  const bad = '<img src=x onerror=alert(1)>';
  const texts = [
    bad, `\`${bad}\``, `\`\`\`\n${bad}\n\`\`\``, `\`\`\`"${bad}\ncode\n\`\`\``, `    ${bad}`, `<pre>${bad}`, `[${bad}](https://a.b)`,
    `[x](https://a.b/"onmouseover="alert(1))`, `[x](https://a.b '"onmouseover="alert(1)')`, `[x](https://a.b "\\" onmouseover=\\"alert(1)")`,
    `![${bad}](x)`, `https://a.b/"onmouseover="alert(1)`, '[x](javascript:alert(1))', '[x](&#106;avascript:alert(1))',
  ];
  for (const text of texts) {
    // What is left of the tags must hold no handler and no script address.
    const tags = renderMarkdown(text).match(/<[^>]*>/g)!.map((t) => t.replace(/"[^"]*"/g, '""'));
    expect(tags.join(' '), text).not.toMatch(/onerror|onmouseover|<script/i);
    expect(renderMarkdown(text), text).not.toMatch(/href="\s*javascript/i);
    expect(renderMarkdown(text), text).not.toContain('<img src=x');
  }
});
