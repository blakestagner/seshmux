// A lead's tools must come from the seshmux that runs its server. `npx seshmux` is whatever release is
// installed, and an older one has no propose_plan.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { INSTRUCTIONS } from '../../server/lib/bridge/lead-mcp';
import { LEAD_TOOLS } from '../../server/lib/bridge/lead-socket';
import { LEAD_SERVER, writeLeadConfig } from '../../server/lib/leads';

it('gives a lead the tools of this checkout when no seshmux launched the server', async () => {
  const bin = process.env.SESHMUX_BIN;
  delete process.env.SESHMUX_BIN;
  try {
    const config = JSON.parse(await readFile(await writeLeadConfig('token', 'claude'), 'utf8'));
    const { command, args, env } = config.mcpServers[LEAD_SERVER];
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
    const tools = await new Promise<string>((resolve, reject) => {
      let out = '';
      child.on('error', reject);
      child.on('exit', () => reject(new Error(`the tool server stopped: ${out}`)));
      child.stdout.on('data', (d) => {
        out += d;
        if (out.includes('"id":2') && out.endsWith('\n')) resolve(out);
      });
      const send = (msg: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
      send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/list' });
    }).finally(() => child.kill());
    for (const name of ['propose_plan', 'decide_stage', 'start_agent']) expect(tools).toContain(`"name":"${name}"`);
    const listed = tools.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 2).result.tools;
    expect(tools).not.toMatch(/"enum":\["claude"/); // which agents there are is for the server to say
    const fields = listed.find((t: { name: string }) => t.name === 'decide_stage').inputSchema.properties;
    const of = (key: string) => Object.keys(fields[key].items.properties).sort().join(' ');
    // Does the server count on a new field? Then raise LEAD_TOOLS, or leads that are open now are asked for what they don't have.
    expect({ version: LEAD_TOOLS, fields: Object.keys(fields).sort().join(' '), fix: of('fix'), forUser: of('forUser') }).toEqual({
      version: 1,
      fields: 'accept answers fix forUser instructions lessons noWork proceed sendTo',
      fix: 'agent answer expected location problem',
      forUser: 'finding options question recommendation',
    });
  } finally {
    if (bin !== undefined) process.env.SESHMUX_BIN = bin;
  }
}, 20_000);

it('keeps the lead\'s instructions under what Claude Code passes on', () => {
  expect(INSTRUCTIONS.length).toBeLessThan(4096); // the rest is cut without a word
});
