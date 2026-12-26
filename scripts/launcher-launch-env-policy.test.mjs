// Figma is started with an environment in which its own `codex plugin list`
// check ends at once instead of hanging.
//
// macmini_m1, 2026-12-22 to 12-26: each Figma start left 16-17 hung `codex`
// processes (5.9-11.0 GB on a 16 GB host) and a JetsamEvent followed 6-8
// minutes later. See the comment on figmaLaunchEnvironment in the launcher.
//
// The second half replays what Figma 126.13.7 does with that environment. It
// needs /usr/bin/false and /bin/sh, so it runs on macOS and Linux alike.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFile, exec} from 'node:child_process';
import {promisify} from 'node:util';

const source = readFileSync(new URL('../skills/figma-product-mcp/scripts/figma_product_mcp.swift', import.meta.url), 'utf8');

const declared = source.match(/let figmaLaunchEnvironment = \[([^\]]*)\]/);
assert.ok(declared, 'figmaLaunchEnvironment is declared');
const environment = Object.fromEntries([...declared[1].matchAll(/"([A-Z_]+)":\s*"([^"]*)"/g)].map(m => [m[1], m[2]]));
assert.equal(environment.SHELL, '/usr/bin/false', 'the login-shell lookup must fail');
assert.ok(environment.PATH, 'PATH is set, because the caller\'s PATH is inherited otherwise');
for (const dir of environment.PATH.split(':')) {
  assert.match(dir, /^\/(usr\/)?s?bin$/, `PATH holds system directories only, got ${dir}`);
}

const launch = source.slice(source.indexOf('func launchFigmaIfNeeded('));
const body = launch.slice(0, launch.indexOf('\n}\n'));
const setAt = body.indexOf('configuration.environment = figmaLaunchEnvironment');
assert.ok(setAt > 0, 'the launch configuration carries the environment');
assert.ok(setAt < body.indexOf('openApplication('), 'it is set before Figma is opened');

// What Figma does: resolve the login shell's environment, fall back to its own
// on failure, then exec `codex plugin list` with no timeout.
let resolved = false;
try {
  await promisify(execFile)(environment.SHELL, ['-l', '-i', '-c', 'env -0'], {timeout: 5000});
  resolved = true;
} catch {}
assert.equal(resolved, false, 'the shell lookup fails, so Figma keeps its own environment');
const started = Date.now();
const failure = await promisify(exec)('codex plugin list', {env: {PATH: environment.PATH}, timeout: 10000}).then(() => null, error => error);
assert.ok(failure, 'codex is not runnable from this PATH');
assert.equal(failure.code, 127, 'command not found');
assert.ok(Date.now() - started < 5000, 'and it ends at once');

console.log('launcher-launch-env-policy: ok');
