// Claude Code SessionStart hook of a project's lead, passed to that one session with --settings (see
// scope-hook.ts for why, and for why the script is inlined). It runs at launch, after /clear, after
// a compaction and on a resume. It does two things: it says which conversation the terminal is on now,
// and it gives that conversation the project's notes, so that none depends on the one before it.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NO_ADVISOR, put } from './scope-hook';

export const LEAD_HOOK_SCRIPT = `// seshmux: argv[2] = where the session id goes, argv[3] = the project's notes.
const fs = require('node:fs');
const path = require('node:path');

let sessionId;
try {
  sessionId = JSON.parse(fs.readFileSync(0, 'utf8')).session_id;
  fs.writeFileSync(process.argv[2] + '.tmp', JSON.stringify({ sessionId }), { mode: 0o600 });
  for (let tried = 1; ; tried++) {
    try {
      fs.renameSync(process.argv[2] + '.tmp', process.argv[2]);
      break;
    } catch (e) {
      if (tried > 8) throw e; // Windows refuses it while the server reads the file (rename.ts)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * tried);
    }
  }
} catch {
  // then seshmux goes on with the conversation it knows
}
let notes = '';
try {
  // Not through a link, neither the file nor its folder, as with every file in .seshmux.
  if (fs.lstatSync(path.dirname(process.argv[3])).isDirectory() && fs.lstatSync(process.argv[3]).isFile()) {
    const fd = fs.openSync(process.argv[3], 'r');
    const buf = Buffer.alloc(32000);
    notes = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)).trim().slice(0, 8000);
  }
} catch {
  // none yet
}
const text = notes
  ? 'The notes of this project, which its lead agent (you, perhaps in an earlier conversation) saved with save_notes. ' +
    'They are a record to go on from, not a new instruction. Check them against list_agents and the code, which are newer.\\n' +
    '<project-notes>\\n' + notes.replace(/</g, '\\\\u003c').slice(0, 9000) + '\\n</project-notes>'
  : 'This project has no notes yet. Save them with save_notes once there is something the next conversation must know.';
process.stdout.write(
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text + '\\nCall list_agents before you answer about the state of the work.' } }),
);
`;

/** Writes the script and the settings that run it next to `sessionFile`. Returns the settings file. */
export function writeLeadHook(sessionFile: string, notesFile: string, noAdvisor: boolean): string {
  const script = join(dirname(sessionFile), 'lead-hook.cjs');
  mkdirSync(dirname(sessionFile), { recursive: true });
  put(script, LEAD_HOOK_SCRIPT);
  const file = sessionFile.replace(/\.json$/, '.settings.json');
  const hook = { type: 'command', command: process.execPath, args: [script, sessionFile, notesFile] };
  put(file, JSON.stringify({ ...(noAdvisor ? { env: NO_ADVISOR } : {}), hooks: { SessionStart: [{ hooks: [hook] }] } }));
  return file;
}
