// Claude Code PreToolUse hook that keeps a run agent's editing tools inside its files. It is passed
// to that one session with --settings, so no settings file of the user or the project is touched.
// The script is inlined for the reason status-hook-script.ts gives, and is plain Node so that it
// runs on Windows too.
//
// The rule mirrors outsideFiles() in server/lib/review.ts, and file-scope.test.ts feeds both the
// same cases. It fails open: the review is the gate.

import { replaceFileSync } from '../rename';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SCOPE_HOOK_SCRIPT = `// seshmux: refuses an edit outside the files this run agent owns. argv[2] is its scope file.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The real name of a file that may not exist yet: links and /private on macOS give a folder two.
function real(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (e) {
    const up = path.dirname(file);
    if (e.code !== 'ENOENT' || up === file) throw e;
    return path.join(real(up), path.basename(file));
  }
}
const refuse = (permissionDecisionReason) =>
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } }),
  );
function inProject(file, root) {
  const { stdout } = spawnSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true });
  return (stdout || '').split('\\0').some((line) => {
    if (!line.startsWith('worktree ')) return false;
    try {
      const rel = path.relative(real(line.slice(9)), file);
      return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
    } catch {
      return false; // its folder is gone
    }
  });
}
const isOwned = (file, owns) => owns.some((own) => file === own || file.startsWith(own + '/'));

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const { dir, owns, frozen, granted } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const target = input.tool_input.file_path || input.tool_input.notebook_path;
  const root = real(dir);
  const rel = path.relative(root, real(path.resolve(input.cwd || dir, target)));
  const file = rel.split(path.sep).join('/');
  const outside = rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
  // Outside its own folder, only the other checkouts of this project are off limits: the user's own,
  // the shared branch and those of other agents. The review sees none of them.
  const elsewhere = outside && inProject(real(path.resolve(input.cwd || dir, target)), root);
  if (elsewhere) refuse('Refused by seshmux: ' + target + ' is in another checkout of this project. Work only in ' + root + ', where you have the same files.');
  if (
    !outside &&
    !file.startsWith('.seshmux/') && // its report goes there
    !granted.includes(file) &&
    (!isOwned(file, owns) || isOwned(file, frozen)) && // owning nothing, it may change nothing
    // The review only sees what git does, so an ignored file is not held back. 1 = not ignored.
    spawnSync('git', ['check-ignore', '-q', '--', file], { cwd: root, windowsHide: true }).status === 1
  ) {
    refuse(
            'Refused by seshmux: ' + file + ' is not one of your files in this run. ' +
            'Do not change it, also not with the shell. Only to undo a change of your own to it, restore it with git checkout <the commit before your change> -- <file>. If your work needs it, stop, commit what you have, and write ' +
            '.seshmux/report.json with "status":"blocked", the commit from git rev-parse HEAD, a short "summary", and in "questions" ' +
            'the path of the file and what must change in it.',
    );
  }
} catch {
  // then the edit goes through
}
`;

// Whole, and only when it changed, because an agent may be reading it.
export function put(file: string, text: string): void {
  try {
    if (readFileSync(file, 'utf8') === text) return;
  } catch {
    /* not there yet */
  }
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  replaceFileSync(`${file}.tmp`, file);
}

/** Writes the script and the settings that run it next to `scopeFile`. Returns the settings file. */
// Claude Code's advisor tool lets a session consult a stronger model. A session whose model seshmux chose gets none.
export const NO_ADVISOR = { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' };

export function writeScopeHook(scopeFile: string): string {
  const script = join(dirname(scopeFile), 'scope-hook.cjs');
  put(script, SCOPE_HOOK_SCRIPT);
  const file = scopeFile.replace(/\.json$/, '.settings.json');
  // With `args` there is no shell, so no quoting differs between platforms.
  const hook = { type: 'command', command: process.execPath, args: [script, scopeFile] };
  put(file, JSON.stringify({ env: NO_ADVISOR, hooks: { PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [hook] }] } }));
  return file;
}
