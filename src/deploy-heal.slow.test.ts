// The deployment heals what it can wait out or prove (self-healing wave 3): the HTTPS console's true cause when this Mac
// can't resolve its own tailnet name. Run through deploy-browser's own phases (test/deploy-phases-fixture.ts) against a
// real orders database, journal and backups in a scratch folder; launchd, ps and the network are recorded fakes.
import { expect, test } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { reachConsole } from '../scripts/console-probe.mjs';
import { deployment } from '../test/deploy-phases-fixture.js';

const TAILNET = 'https://console.example.ts.net';
const OWN = '100.101.102.103';
const unresolved = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); };
const interfaces = () => ({ utun4: [{ address: OWN, family: 'IPv4', internal: false }] });

/** The fixture's deployment with the configured console on this Mac's tailnet name, which this Mac can't resolve; the
 * console answers (or not) at this Mac's own Tailscale address. Notes said along the way are kept apart. */
async function tailnetDeployment(answersAtOwnAddress: boolean) {
  const notes: string[] = [];
  const asked: string[] = [];
  const d = await deployment({ wrap: args => ({
    ...args, publicUrl: TAILNET,
    say: (message: unknown) => { if (typeof message === 'string' && message.startsWith('  ')) notes.push(message.trim()); else args.say(message); },
    reach: (url: string) => reachConsole(url, { fetch: args.fetch, lookup: unresolved, interfaces,
      via: async (target: string, address: string) => { asked.push(`${address} ${target}`); return answersAtOwnAddress ? { ok: false, status: 303 } : null; } }),
  }) });
  d.hooks.fetch = () => { if (d.log.at(-1)?.startsWith(`fetch ${TAILNET}`)) throw Error('getaddrinfo ENOTFOUND'); };
  return { d, notes, asked };
}

test('prepare goes on when the console answers at this Mac\'s own Tailscale address, and says the true cause', async () => {
  const { d, notes, asked } = await tailnetDeployment(true);
  try {
    await d.phases.prepare({ packageSha256: 'staged' });
    expect(d.journal().phase).toBe('backup-verified');
    expect(asked).toEqual([`${OWN} ${TAILNET}/t/task`]);
    expect(notes).toEqual([expect.stringContaining("this Mac's Tailscale DNS isn't resolving its own name (console.example.ts.net: ENOTFOUND)")]);
  } finally { d.close(); }
});

test('not answering there either: prepare refuses before anything is paused, naming the true cause instead of "does not answer"', async () => {
  const { d } = await tailnetDeployment(false);
  try {
    const refused = d.phases.prepare({ packageSha256: 'staged' });
    await expect(refused).rejects.toThrow(`The configured HTTPS console (${TAILNET}) can't be reached: this Mac's Tailscale DNS isn't resolving its own name`);
    await expect(refused).rejects.toThrow('so nothing was paused');
    expect(existsSync(join(d.stage, 'deployment.json'))).toBe(false);
  } finally { d.close(); }
});
