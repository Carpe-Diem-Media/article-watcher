import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, link, symlink, chmod, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fingerprintToolchain } from './fingerprint-recovery-toolchain.mjs';

test('fingerprints compiler and resolved required/optional package files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vaw39-toolchain-test-'));
  try {
    const metadata = { integrity: 'sha512-fixture', version: '1.0.0', resolved: 'https://example.invalid/fixture.tgz' };
    const names = ['typescript', 'wrangler', 'runtime'];
    const packages = Object.fromEntries(names.map(name => ['node_modules/' + name, { ...metadata }]));
    packages['node_modules/wrangler'].dependencies = { runtime: '1.0.0' };
    packages['node_modules/wrangler'].optionalDependencies = { absent: '1.0.0' };
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages }), { mode: 0o600 });
    await mkdir(join(root, 'node_modules'), { mode: 0o700 });
    for (const name of names) {
      await mkdir(join(root, 'node_modules', name), { recursive: true, mode: 0o700 });
      await writeFile(join(root, 'node_modules', name, 'index.js'), name, { mode: 0o600 });
    }
    const reference = fingerprintToolchain(root);
    assert.deepEqual(reference.packages['node_modules/wrangler'].references, {
      absent: null, runtime: 'node_modules/runtime',
    });
    for (const name of ['typescript', 'runtime']) {
      const file = join(root, 'node_modules', name, 'index.js');
      await writeFile(file, 'changed');
      assert.notDeepEqual(fingerprintToolchain(root), reference);
      await writeFile(file, name);
    }
    const ancestor = join(root, 'node_modules');
    await chmod(ancestor, 0o777);
    assert.throws(() => fingerprintToolchain(root), /TOOLCHAIN_UNSAFE/);
    await chmod(ancestor, 0o700);
    await rename(ancestor, ancestor + '-saved');
    await symlink(ancestor + '-saved', ancestor);
    assert.throws(() => fingerprintToolchain(root), /TOOLCHAIN_RESOLUTION|TOOLCHAIN_ROOT_REDIRECTED/);
    await rm(ancestor);
    await rename(ancestor + '-saved', ancestor);
    await writeFile(join(ancestor, 'runtime.js'), 'unexpected shadow', { mode: 0o600 });
    assert.throws(() => fingerprintToolchain(root), /TOOLCHAIN_RESOLUTION/);
    await rm(join(ancestor, 'runtime.js'));
    const runtime = join(root, 'node_modules/runtime/index.js');
    const alternate = join(root, 'alternate');
    await link(runtime, alternate);
    assert.throws(() => fingerprintToolchain(root), /TOOLCHAIN_UNSAFE/);
    await rm(alternate);
    await symlink(runtime, join(root, 'node_modules/runtime/unexpected.js'));
    assert.throws(() => fingerprintToolchain(root), /TOOLCHAIN_UNSAFE/);
    await rm(join(root, 'node_modules/runtime'), { recursive: true });
    assert.throws(() => fingerprintToolchain(root), /DEPENDENCY_MISSING/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
