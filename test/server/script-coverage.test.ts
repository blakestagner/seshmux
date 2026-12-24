// Real folders with a package.json. No command in here is ever run.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { notChecked } from '../../server/lib/script-coverage';

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'smx-scripts-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const pkg = (scripts: object, more: object = {}, sub = '') => {
  mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, sub, 'package.json'), JSON.stringify({ scripts, ...more }));
};
const left = (...commands: (string | undefined)[]) => notChecked(dir, commands.map((command) => ({ command })));
const BUILD = 'npm run build';
const LINT = 'npm run lint';

describe('notChecked', () => {
  it('finds what the live run missed', async () => {
    pkg({ dev: 'next dev', build: 'next build', start: 'next start', lint: 'eslint' });
    expect(await left('npx tsc --noEmit', 'node --test lib/scale/scale.test.ts', undefined)).toEqual([BUILD, LINT]);
    expect(await left(BUILD, LINT)).toEqual([]);
    expect(await left('env -u NODE_ENV npm run build', 'env -i A=1 npm run lint')).toEqual([]); // the second live run
  });

  it('says nothing without a package.json it can read', async () => {
    expect(await left('make')).toBeUndefined();
    writeFileSync(join(dir, 'package.json'), '{');
    expect(await left('make')).toBeUndefined();
    writeFileSync(join(dir, 'package.json'), '{"scripts":["x"],"workspaces":7}');
    expect(await left('make')).toEqual([]);
  });

  it('gets through scripts that call themselves with ever more arguments, and odd values', async () => {
    const twice = (name: string) => `npm run ${name} -- x && npm run ${name} -- y`;
    pkg({ lint: 'eslint', test: 'npm run test -- x', build: twice('a'), a: twice('b'), b: twice('a') }, { name: { toString: 1 } });
    expect(await left('npm run lint', 'npm run test', 'npm run a')).toEqual([BUILD]);
    expect(await left('npm run a', 'npm run lint')).toContain(BUILD);
  });

  it.each([
    'npm run lint', 'npm run-script lint', 'npm run lint --silent', 'npm --prefix . run lint', 'CI=1 npm run lint 2>&1',
    'pnpm lint', 'pnpm run lint', 'yarn lint', 'yarn run lint', 'bun run lint', 'cd src && cd .. && npm run lint',
    'eslint src', 'npx eslint src', 'npx --no-install eslint "src"', './node_modules/.bin/eslint src', 'yarn eslint src',
    'npm run all', 'npm test', 'npm run build && echo ok',
  ])('%s runs lint', async (command) => {
    pkg({ lint: 'eslint src', all: 'npm run tidy', tidy: 'npm run lint && npm run all', pretest: 'npm run lint', test: 'x', build: 'npm run lint && y' });
    expect(await left(command)).not.toContain(LINT);
  });

  it.each([
    'npm run lint || true', 'npm run lint; echo done', 'npm run lint | tee log', 'npm run lint &', 'echo "npm run lint"',
    'echo npm run lint', 'true # && npm run lint', 'eslint src/one.ts', 'eslint', 'npm run lint -- src/one.ts',
    'npm run lint --dry-run', 'npm lint', 'cd web && npm run lint', 'pushd web && npm run lint', 'npm --prefix web run lint',
    'npm run lint:fix', 'npm run soft', 'echo $(npm run lint)', 'SKIP=1 eslint src', 'exit 0 && npm run lint', 'npm run gone',
  ])('%s does not count as running lint', async (command) => {
    pkg({ lint: 'eslint src', 'lint:fix': 'eslint src --fix', soft: 'npm run lint || true' });
    expect(await left(command)).toEqual([LINT]);
  });

  it('a script made of several commands counts when all of them are run', async () => {
    pkg({ build: 'npm run types && vite build', types: 'tsc -b' });
    expect(await left('npx tsc -b')).toEqual([BUILD]);
    expect(await left('npx tsc -b', 'npx vite build')).toEqual([]);
    pkg({ build: 'a | b' });
    expect(await left('a')).toEqual([BUILD]);
  });

  it('knows other names, and what is not a check', async () => {
    pkg({ 'type-check': 'a', 'lint:js': 'b', 'lint:css': 'c', 'lint:fix': 'd', 'test:watch': 'e', test: 'echo "Error: no test specified" && exit 1', 'build:docs': 'f', build: 'g' });
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
    expect(await left()).toEqual(['pnpm build', 'pnpm lint:js', 'pnpm lint:css', 'pnpm type-check']);
  });

  it('looks in workspace packages, unless the script of the root runs theirs', async () => {
    const workspaces = { workspaces: ['packages/*'] };
    pkg({ build: 'turbo run build', test: 'vitest run' }, workspaces);
    pkg({ build: 'vite build', lint: 'eslint', test: 'vitest run' }, { name: '@x/web' }, 'packages/web');
    const web = `${LINT} (packages/web)`;
    expect(await left('npx turbo run build', 'npm test')).toEqual([web, 'npm run test (packages/web)']);
    for (const command of [
      'npm run lint -w @x/web', 'npm run lint --workspace=packages/web', 'npm run lint --workspaces', 'pnpm -r lint',
      'pnpm --filter @x/web lint', 'yarn workspace @x/web lint', 'cd packages/web && npx eslint', 'npm --prefix packages/web run lint',
    ]) {
      expect(await left(command), command).not.toContain(web);
    }
    for (const command of ['npm run lint -w other', 'npx eslint']) expect(await left(command), command).toContain(web);
  });
});
