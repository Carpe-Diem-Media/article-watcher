/** Prepare offline-only fixtures on a disposable, detached certified checkout. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.argv[2]);
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
assert.equal(git('rev-parse', 'HEAD'), '7402e775c952086493a4b38b08888c3d6c461e57');
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
assert.throws(() => git('symbolic-ref', '-q', 'HEAD'));
for (const file of ['continuation.mjs', 'continuation.node.spec.ts', 'recovery-caller.mjs', 'recovery-grant.mjs', 'recovery-evidence.mjs'])
  copyFileSync(new URL(file, import.meta.url), resolve(root, 'test/support', file));
const pinned = resolve(root, 'test/support/pinned-route-fixture.ts');
const base = readFileSync(pinned, 'utf8');
// The certified generic fixture intentionally uses different setup and execution SHAs.
// Match them for the supervised-specific continuation fixture without changing guards.
assert.equal(base.split("sourceSha: 'a'.repeat(40)").length, 2);
writeFileSync(pinned, base.replace("sourceSha: 'a'.repeat(40)", "sourceSha: 'b'.repeat(40)"));

const text = readFileSync(resolve(root, 'test/routed-staging.node.spec.ts'), 'utf8');
const marker = "it.each(['terminal replay', 'wrong category', 'uncertain Teams', 'lost scanner exclusion', 'lost staging containment'])";
const point = "      await expect(handoff(second, 'wrong-order')).rejects.toThrow();";
assert.equal(text.split(marker).length, 2);
assert.equal(text.split(point).length, 2);
const body = readFileSync(new URL('supervised-recovery.fixture.inc', import.meta.url), 'utf8');
const fixture = text.replace(marker, marker.replace("['terminal replay'", "['recovery caller', 'recovery caller lost response with card', 'recovery caller lost response without card', 'terminal replay'"))
  // Keep the inherited negative case distinct from the aligned synthetic SHA.
  .replace("if (attack === 'wrong candidate') parsed.sourceSha = 'b'.repeat(40);",
    "if (attack === 'wrong candidate') parsed.sourceSha = (parsed.sourceSha === 'b'.repeat(40) ? 'a' : 'b').repeat(40);")
  .replace('      let clock = time;', '      let clock = time;\n      let interruptPromotion = false;')
  .replace('        async verifyStaging() {\n          if (stagingLost)', "        async verifyStaging(phase) {\n          if (interruptPromotion && phase === 'promotion') clock += 31_000;\n          if (stagingLost)")
  .replace(point, body + '\n' + point);
writeFileSync(resolve(root, 'test/supervised-recovery.generated.node.spec.ts'), `import { spawnSync } from 'node:child_process';
import * as recoveryDispatch from '../src/ready-dispatch';
import * as recoverySession from '../src/dispatch-session';
import * as recoveryGraph from '../src/dispatch-graph';
import * as recoveryWordPress from '../src/dispatch-wordpress-teams';
import * as recoveryStaging from '../src/staging-preflight';
import { sameSite } from '../src/routing/policy';
import { RoutePackages } from '../src/routing/route-package';
import { readSupervisedApproval } from '../src/supervised-approval';
import { readSupervisedProducerRecord } from '../src/trusted-ready-provider';
import { createRoutedPassStore } from '../src/routed-pass-store';
import { composeRecovery, runRecovery } from './support/recovery-caller.mjs';
` + fixture, { flag: 'wx' });
