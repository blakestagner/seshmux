// A chosen model must reach the CLI as an option, never be swallowed by or swallow the prompt.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeProvider } from '../../server/lib/providers/claude';
import { CodexProvider } from '../../server/lib/providers/codex';
import { checkModel, type AgentProvider } from '../../server/lib/providers/types';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'smx-models-'));
  mkdirSync(join(home, '.codex'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const cache = (text: string) => writeFileSync(join(home, '.codex', 'models_cache.json'), text);

describe('withModel and withoutSubagents', () => {
  const { commands: claude } = new ClaudeProvider();
  const { commands: codex } = new CodexProvider();
  const both = (c: typeof claude, argv: string[]) => c.withoutSubagents(c.withModel(argv, 'm1'));
  // With a chosen model goes the switch that keeps the advisor tool's stronger model out.
  const C = ['--disallowedTools=Agent,Task,Workflow', '--model=m1', '--settings={"env":{"CLAUDE_CODE_DISABLE_ADVISOR_TOOL":"1"}}'];
  const X = ['--disable=multi_agent', '--disable=multi_agent_v2', '--model=m1'];

  it('claude: options go straight after the binary, the rest stays last', () => {
    for (const argv of [
      claude.fresh('/r'),
      claude.freshPrompt!('/r', '--model=evil'),
      claude.resume('/r', 'id'),
      claude.headlessPlan('/r', 'task'),
    ]) {
      expect(both(claude, argv)).toEqual([argv[0], ...C, ...argv.slice(1)]);
    }
  });

  it('claude: a lead loses the editing tools too, in one flag, and a prompt is never taken for that flag', () => {
    const lead = (argv: string[]) => claude.withoutSubagents(claude.withoutEditing!(argv));
    const flag = '--disallowedTools=Edit,Write,NotebookEdit,MultiEdit,Agent,Task,Workflow';
    expect(lead(claude.resume('/r', 'id'))).toEqual(['claude', flag, '--resume=id']);
    expect(lead(claude.freshPrompt!('/r', '--disallowedTools=x'))).toEqual(['claude', flag, '--', '--disallowedTools=x']);
  });

  it('codex: options go after the subcommand when there is one, always before `--`', () => {
    expect(both(codex, codex.fresh('/r'))).toEqual(['codex', ...X]);
    expect(both(codex, codex.resume('/r', 'id'))).toEqual(['codex', 'resume', ...X, '--', 'id']);
    expect(both(codex, codex.continue('/r'))).toEqual(['codex', 'resume', ...X, '--last']);
    expect(both(codex, codex.headlessPlan('/r', 'exec'))).toEqual([
      'codex', 'exec', ...X, '-s', 'read-only', '-C', '/r', '--', 'exec',
    ]);
  });
});

describe('models()', () => {
  it('claude offers its aliases', async () => {
    expect((await new ClaudeProvider().models()).map((m) => m.id)).toEqual(['haiku', 'sonnet', 'opus', 'fable']);
  });

  it('codex reads its own cache, without the models it hides', async () => {
    cache(
      JSON.stringify({
        models: [
          { slug: 'gpt-a', display_name: 'GPT A', visibility: 'list' },
          { slug: 'gpt-b' },
          { slug: 'internal', display_name: 'Internal', visibility: 'hide' },
          { display_name: 'no slug' },
          null,
        ],
      }),
    );
    expect(await new CodexProvider({ homeDir: home }).models()).toEqual([
      { id: 'gpt-a', label: 'GPT A' },
      { id: 'gpt-b', label: 'gpt-b' },
    ]);
  });

  it('codex: a missing, broken or unexpected file gives none', async () => {
    const codex = new CodexProvider({ homeDir: home });
    expect(await codex.models()).toEqual([]);
    for (const text of ['{', 'null', '{"models":{}}']) {
      cache(text);
      expect(await codex.models()).toEqual([]);
    }
  });
});

describe('checkModel', () => {
  const offering = (...ids: string[]) => async () =>
    [{ id: 'codex', models: async () => ids.map((id) => ({ id, label: id })) }] as unknown as AgentProvider[];

  it('accepts an offered model and refuses any other', async () => {
    await expect(checkModel('codex', 'gpt-a', offering('gpt-a'))).resolves.toBeUndefined();
    await expect(checkModel('codex', 'gpt-z', offering('gpt-a'))).rejects.toThrow(/gpt-z/);
  });

  it('refuses a malformed id, even when the list is unknown', async () => {
    for (const bad of ['', '-x', '--model', 'a b', 'a\nb', '%PATH%', 'a"b']) {
      await expect(checkModel('codex', bad, offering())).rejects.toThrow(/not a valid model/);
    }
  });

  it('accepts a well-formed id when the list is unknown', async () => {
    await expect(checkModel('codex', 'gpt-5.4-mini', offering())).resolves.toBeUndefined();
  });

  it('refuses an agent that is not installed', async () => {
    await expect(checkModel('claude', 'haiku', offering())).rejects.toThrow(/not available/);
  });
});
