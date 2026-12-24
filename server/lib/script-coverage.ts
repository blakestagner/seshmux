// Which of the project's own build, lint, typecheck and test scripts no check command runs. Only
// read from package.json and the command text, nothing is ever run. What it cannot follow counts
// as not run: a list that is too long costs a look, a script missing from it looks like a pass.

import path from 'node:path';
import { detectManager, readPkg, runLine, workspaceDirs, type PackageManager } from './dev-script';
import { readdir } from 'node:fs/promises';

interface Package {
  dir: string; // '' = the root
  name: string;
  scripts: Record<string, string>;
}

const KINDS = ['build', 'lint', 'type-?check|check-?types|types|tsc', 'check', 'test'];
const NOT_A_CHECK = /[:-](watch|dev|debug|ui|fix|update|write|serve|open|headed|report)\b/;
const TO_PACKAGES = /\b(turbo|nx|lerna|wsrun)\b|\s-(ws|r)\b|--workspaces\b|--recursive\b|\bworkspaces (foreach|run)\b/;
const STEPS_MAX = 1000; // scripts can call each other without end, with other arguments each time
const ASSIGNMENT = /^[A-Za-z_]\w*=/;

/** The scripts of one kind: `lint`, or without it `lint:js` and `lint:css`. */
function scriptsOf(kind: string, { scripts }: Package): string[] {
  const names = Object.keys(scripts).filter((n) => !/no test specified/.test(scripts[n])); // npm init writes that
  const exact = names.filter((n) => new RegExp(`^(${kind})$`).test(n));
  return exact.length ? exact : names.filter((n) => new RegExp(`^(${kind})[:-][\\w:.-]+$`).test(n) && !NOT_A_CHECK.test(n));
}

/**
 * The words of each command in `a && b && c`. Null for any other shell syntax: after a pipe, `;`
 * or `||`, a failure does not have to fail the whole line.
 */
function parse(line: string): string[][] | null {
  const commands: string[][] = [[]];
  let word: string | null = null;
  const end = () => {
    if (word !== null) commands.at(-1)!.push(word);
    word = null;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '`' || (c === '$' && line[i + 1] === '(')) return null;
    if (c === '"' || c === "'") {
      const close = line.indexOf(c, i + 1);
      const text = line.slice(i + 1, close);
      if (close < 0 || (c === '"' && /[`\\]|\$\(/.test(text))) return null;
      word = (word ?? '') + text;
      i = close;
    } else if (/\s/.test(c)) end();
    else if (c === '&' && line[i + 1] === '&') {
      end();
      commands.push([]);
      i++;
    } else if (c === '>') {
      if (word && !/^\d$/.test(word)) end();
      word = null;
      const target = /^>>?(&\d|\s*[\w./-]+)/.exec(line.slice(i));
      if (!target) return null;
      i += target[0].length - 1;
    } else if (/[|;&()<\\\n]/.test(c) || (c === '#' && word === null)) return null;
    else word = (word ?? '') + c;
  }
  end();
  return commands;
}

/** What running a command line comes to. */
class Trace {
  scripts = new Set<string>(); // run as they are, without extra arguments
  commands = new Set<string>(); // everything that is not a script
  followed = true; // false = something in it could not be read
  private seen = new Set<string>();

  constructor(
    private packages: Package[],
    private manager: PackageManager,
  ) {}

  run(line: string, dir: string, args: string[] = []): void {
    const commands = parse(line);
    if (!commands) {
      this.followed = false;
      return;
    }
    commands.at(-1)!.push(...args);
    for (const words of commands) {
      if (words[0] === 'cd' && words.length === 2 && !/[$~]/.test(words[1])) dir = inside(dir, words[1]);
      else if (!words.length || /^(cd|pushd|popd|exit|exec|eval)$/.test(words[0])) {
        this.followed = false;
        return;
      } else this.command(words, dir);
    }
  }

  script(pkg: Package, name: string, args: string[] = []): void {
    const key = JSON.stringify([pkg.dir, name, args]);
    if (this.seen.has(key)) return;
    if (this.seen.size >= STEPS_MAX) {
      this.followed = false;
      return;
    }
    this.seen.add(key);
    if (!args.length) this.scripts.add(idOf(pkg, name));
    const own = (n: string) => (Object.hasOwn(pkg.scripts, n) ? pkg.scripts[n] : '');
    if (this.manager === 'npm' && own(`pre${name}`)) this.run(own(`pre${name}`), pkg.dir);
    this.run(own(name), pkg.dir, args);
    if (this.manager === 'npm' && own(`post${name}`)) this.run(own(`post${name}`), pkg.dir);
  }

  private command(words: string[], dir: string): void {
    // `env -u NODE_ENV npm run build` is still the build: -u takes a name, -i takes none.
    const at = words.findIndex((w, i) => !ASSIGNMENT.test(w) && !/^(cross-env|env|-i|-u|--)$/.test(w) && words[i - 1] !== '-u');
    const [tool, ...rest] = at < 0 ? [] : words.slice(at);
    const call = /^(npm|pnpm|yarn|bun)$/.test(tool ?? '') ? this.call(tool as PackageManager, rest, dir) : 'other';
    if (call === 'unclear') this.followed = false;
    else if (call === 'other') this.commands.add(JSON.stringify([dir, ...words.slice(0, Math.max(at, 0)), ...program(words.slice(Math.max(at, 0)))]));
    else for (const pkg of call.packages) this.script(pkg, call.name, call.args);
  }

  /** The script a package manager is asked to run. */
  private call(tool: PackageManager, words: string[], dir: string): { packages: Package[]; name: string; args: string[] } | 'other' | 'unclear' {
    let packages: Package[] | undefined;
    let explicit = false;
    let name: string | undefined;
    let args: string[] = [];
    const find = (which?: string) =>
      this.packages.filter((p) => p.dir && (p.name === which || p.dir === inside('', which ?? '')));
    for (let i = 0; i < words.length; i++) {
      // npm reads its own flags after the script too. The others pass on all that follows it.
      if (name !== undefined && (tool !== 'npm' || words[i] === '--')) {
        args = [...args, ...words.slice(words[i] === '--' ? i + 1 : i)];
        break;
      }
      const [flag, joined] = words[i].startsWith('--') ? words[i].split(/=(.*)/s) : [words[i]];
      const value = () => joined ?? words[++i];
      if (/^(--silent|-s|--if-present)$/.test(flag)) continue;
      if ((tool === 'npm' && /^(--prefix|-C)$/.test(flag)) || (tool === 'pnpm' && /^(--dir|-C)$/.test(flag)) || flag === '--cwd') {
        dir = inside(dir, value() ?? '');
      } else if ((tool === 'npm' && /^(--workspace|-w)$/.test(flag)) || (tool === 'pnpm' && /^(--filter|-F)$/.test(flag))) {
        packages = [...(packages ?? []), ...find(value())];
      } else if ((tool === 'npm' && /^(--workspaces|-ws)$/.test(flag)) || (tool === 'pnpm' && /^(--recursive|-r)$/.test(flag))) {
        packages = this.packages.filter((p) => p.dir);
      } else if (tool === 'yarn' && flag === 'workspace' && !explicit && name === undefined) packages = find(words[++i]);
      else if (flag.startsWith('-')) return 'unclear';
      else if (name !== undefined) args.push(words[i]);
      else if (!explicit && (flag === 'run' || flag === 'run-script')) explicit = true;
      else name = flag;
    }
    if (name === undefined) return 'unclear';
    if (!explicit) {
      if (/^(t|tst)$/.test(name) && tool !== 'yarn' && tool !== 'bun') name = 'test';
      if (tool === 'npm' && name !== 'test') return 'other';
      if ((tool === 'bun' && /^(test|build)$/.test(name)) || (tool === 'yarn' && name === 'check')) return 'other'; // built in
    }
    const wanted = name;
    const having = (packages ?? this.packages.filter((p) => p.dir === dir)).filter((p) => Object.hasOwn(p.scripts, wanted));
    if (having.length) return { packages: having, name, args };
    return explicit || packages ? 'unclear' : 'other';
  }
}

const inside = (dir: string, to: string): string => path.posix.join(dir, to).replace(/^\.?\/?$|\/$/g, '');
const idOf = (pkg: Package, name: string) => JSON.stringify([pkg.dir, name]);

/** Without what only finds the program: `npx next build` is `next build`. */
function program(words: string[]): string[] {
  const line = words.join('\0').replace(/^(npx(\0(--yes|-y|--no|--no-install))?|bunx|(npm|pnpm|yarn)\0exec(\0--)?|yarn|pnpm)\0/, '');
  return line.replace(/^(\.\/)?node_modules\/\.bin\//, '').split('\0');
}

/**
 * Those scripts as the user would run them, such as `npm run build`. Undefined when there is no
 * package.json to read, because then nothing is known. Never throws: the board shows every project
 * at once, and one odd package.json must not take the others with it.
 */
export async function notChecked(root: string, checks: { command?: string }[]): Promise<string[] | undefined> {
  try {
    return await find(root, checks);
  } catch (e) {
    console.error('[seshmux] could not read the scripts of', root, e);
    return undefined;
  }
}

async function find(root: string, checks: { command?: string }[]): Promise<string[] | undefined> {
  const rootPkg = await readPkg(root);
  if (!rootPkg) return undefined;
  const packages: Package[] = [];
  const dirs = ['', ...(await workspaceDirs(root, rootPkg)).map((d) => inside('', d))];
  for (const [i, pkg] of (await Promise.all(dirs.map((d) => (d ? readPkg(path.join(root, d)) : rootPkg)))).entries()) {
    if (!pkg) continue;
    const scripts = Object.entries(Object(pkg.scripts)).filter((e): e is [string, string] => typeof e[1] === 'string');
    packages.push({ dir: dirs[i], name: typeof pkg.name === 'string' ? pkg.name : '', scripts: Object.fromEntries(scripts) });
  }
  const manager = detectManager(await readdir(root).catch(() => []));

  const ran = new Trace(packages, manager);
  for (const { command } of checks) if (command) ran.run(command, '');

  const isRun = (pkg: Package, name: string): boolean => {
    if (ran.scripts.has(idOf(pkg, name))) return true;
    const own = new Trace(packages, manager); // the same commands, without going through the script
    own.run(pkg.scripts[name], pkg.dir);
    return own.followed && own.commands.size > 0 && [...own.commands].every((c) => ran.commands.has(c));
  };

  const [top, ...others] = packages;
  return KINDS.flatMap((kind) => {
    const ofRoot = scriptsOf(kind, top);
    const all = ofRoot.some((n) => TO_PACKAGES.test(top.scripts[n])) ? [top] : [top, ...others];
    return all.flatMap((pkg) =>
      scriptsOf(kind, pkg)
        .filter((name) => !isRun(pkg, name))
        .map((name) => runLine(manager, name) + (pkg.dir && ` (${pkg.dir})`)),
    );
  });
}
