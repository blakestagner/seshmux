import { describe, expect, it } from 'vitest';
import { osc52Text } from '../../lib/client/osc52';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

describe('osc52Text', () => {
  it('reads the text, also beyond ASCII', () => {
    expect(osc52Text(`c;${b64('git merge feature/x')}`)).toBe('git merge feature/x');
    expect(osc52Text(`;${b64('naïve ✓')}`)).toBe('naïve ✓');
  });
  it('never answers a read request, and drops what it cannot read', () => {
    expect(osc52Text('c;?')).toBeNull();
    expect(osc52Text('c;')).toBeNull();
    expect(osc52Text('nothing')).toBeNull();
    expect(osc52Text('c;%%%')).toBeNull();
    expect(osc52Text(`c;${'A'.repeat(1_000_001)}`)).toBeNull();
  });
});
