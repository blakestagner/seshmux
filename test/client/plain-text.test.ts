import { describe, it, expect } from 'vitest';
import { plainText } from '../../lib/client/plain-text';

describe('plainText', () => {
  it.each([
    ['**Routes:** done', 'Routes: done'],
    ['***both*** and *one*, then __two words__ and _it_.', 'both and one, then two words and it.'],
    ['**a *nested* b**', 'a nested b'],
    ['**`npm test`** passes', 'npm test passes'],
    ['(**bold**), "*it*"', '(bold), "it"'],
    ['**.env** is ignored', '.env is ignored'],
    ['## Next steps', 'Next steps'],
    ['- one\n* two\n  + three\n1. four', 'one\ntwo\nthree\n1. four'],
    ['see [the docs](https://x.dev/a_(b)_c "Docs") and ![a chart](c.png)', 'see the docs and a chart'],
    ['run `a*b*c` or ``x `y` z``', 'run a*b*c or x `y` z'],
    ['```ts\nconst a = **b**;\n# note\n```\nafter', 'const a = **b**;\n# note\nafter'],
  ])('removes the marks: %j', (from, to) => expect(plainText(from)).toBe(to));

  it.each([
    'a * b', '2 * 3 * 4', '2**3 and 4**5', 'snake_case', 'a_b_c and d_e', '_private', '__init__', '__init__.py',
    '**/*.ts', 'src/**/*.ts and lib/**/*.tsx', '**/*.ts, **/*.tsx', 'src/*.ts and lib/*.ts', '*.ts and *.tsx', '*test*.ts',
    'f(*args, **kwargs) and g(**opts)', 'arr[i](x)', '[x] done', '#42 and C#', 'an open ` tick', '**unfinished',
    '<b>not html</b> & 1 < 2', '',
  ])('keeps as it is: %j', (text) => expect(plainText(text)).toBe(text));

  it('keeps marks written as code', () => {
    expect(plainText('matches `**/*.ts` and `*.md`, not `snake_case`')).toBe('matches **/*.ts and *.md, not snake_case');
  });

  it('is quick on a long line of marks', () => {
    const start = performance.now();
    for (const s of ['*a ', '**a', '_a ', '`a', '[a](']) plainText(s.repeat(3000));
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
