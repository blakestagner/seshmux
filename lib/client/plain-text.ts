// What an agent wrote, as plain text: markdown marks removed, words kept. Not a markdown parser on
// purpose: by the real rules `**/*.ts` has emphasis in it, and a glob or a name must never lose
// characters. Where it could be either, the text stays as it is.

// Emphasis opens before and closes after a visible character, and never inside a word or a path.
const STARS = /(?<![\w*/])(\*{2,3}(?![\s*/])|\*(?![\s*/.]))(.+?)(?<![\s*/])\1(?![\w*/]|\.\w)/g;
const UNDERSCORES = /(?<![\w/.])(?!__\w+__(?!\w))(_{1,3})(?![\s_])(.+?)(?<![\s_])\1(?![\w/(]|\.\w)/g;
const LINK = /(?<![\w\])])!?\[([^\]]+)\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)*(?:\s+"[^"]*")?\)/g;
const CODE = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;

function plainLine(line: string): string {
  const code: string[] = [];
  let text = line
    .replace(/^\s*(?:#{1,6}|[-*+])\s+/, '')
    // Code is put aside, so that nothing in it is taken for a mark.
    .replace(CODE, (_, _ticks, inner: string) => `\uE000${code.push(inner.trim()) - 1}\uE001`)
    .replace(LINK, '$1');
  for (let before = ''; before !== text; ) {
    before = text;
    text = text.replace(STARS, '$2').replace(UNDERSCORES, '$2'); // again for emphasis inside emphasis
  }
  return text.replace(/\uE000(\d+)\uE001/g, (all, i) => code[Number(i)] ?? all);
}

export function plainText(markdown: string): string {
  let fenced = false;
  const out: string[] = [];
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    else out.push(fenced ? line : plainLine(line));
  }
  return out.join('\n');
}
