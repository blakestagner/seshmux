// A lead's tools must come from the seshmux that runs its server. `npx seshmux` is whatever release is
// installed, and an older one has no propose_plan.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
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
  } finally {
    if (bin !== undefined) process.env.SESHMUX_BIN = bin;
  }
}, 20_000);
