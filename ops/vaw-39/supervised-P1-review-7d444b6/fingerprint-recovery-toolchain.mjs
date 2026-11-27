// Run with Node 24 after npm ci --ignore-scripts in a disposable checkout.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function readdirSyncIfPresent(path) {
  try { return readdirSync(path); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}
const roots = ['node_modules/typescript', 'node_modules/wrangler'];

function protectedPath(path, directory) {
  const info = lstatSync(path);
  const sticky = directory && info.uid === 0 && (info.mode & 0o1000);
  if ((!sticky && (info.mode & 0o022)) || ![0, process.getuid()].includes(info.uid) ||
      (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
    throw Error('RECOVERY_TOOLCHAIN_UNSAFE: ' + path);
  }
  return info;
}

export function fingerprintToolchain(root) {
  if (realpathSync(root) !== root) throw Error('RECOVERY_TOOLCHAIN_ROOT_REDIRECTED');
  for (let parent = root; ; parent = dirname(parent)) {
    protectedPath(parent, true);
    if (parent === dirname(parent)) break;
  }
  protectedPath(join(root, 'package-lock.json'), false);
  const lock = readFileSync(join(root, 'package-lock.json'));
  const { packages } = JSON.parse(lock);
  const closure = new Map();
  function visit(location) {
    if (closure.has(location)) return;
    const info = packages[location];
    if (!info?.integrity || !info.resolved || !info.version) throw Error('RECOVERY_TOOLCHAIN_LOCK_IDENTITY');
    const references = {};
    closure.set(location, { version: info.version, resolved: info.resolved, integrity: info.integrity, references });
    for (const name of Object.keys({ ...info.dependencies, ...info.peerDependencies, ...info.optionalDependencies }).sort()) {
      const optional = Object.hasOwn(info.optionalDependencies ?? {}, name) ||
        info.peerDependenciesMeta?.[name]?.optional === true;
      const require = createRequire(join(root, location, 'package.json'));
      const found = require.resolve.paths(name)?.map(directory => join(directory, name)).find(candidate => {
        const names = readdirSyncIfPresent(dirname(candidate));
        const leaf = candidate.slice(dirname(candidate).length + 1);
        if (['.js', '.json', '.node'].some(extension => names.includes(leaf + extension))) {
          throw Error('RECOVERY_TOOLCHAIN_RESOLUTION: ' + name);
        }
        return names.includes(leaf);
      });
      if (!found) {
        if (!optional) throw Error('RECOVERY_TOOLCHAIN_DEPENDENCY_MISSING: ' + name);
        references[name] = null;
        continue;
      }
      if (!found.startsWith(root + '/') || !packages[found.slice(root.length + 1)] || realpathSync(found) !== found) {
        throw Error('RECOVERY_TOOLCHAIN_RESOLUTION: ' + name);
      }
      // The bare CJS import must also remain within the selected package.
      // ESM-only packages can lack a CJS export, but their package files still get pinned.
      let entry;
      try { entry = require.resolve(name); } catch (error) {
        if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) {
          throw Error('RECOVERY_TOOLCHAIN_RESOLUTION: ' + name);
        }
      }
      if (entry && !entry.startsWith(found + '/')) throw Error('RECOVERY_TOOLCHAIN_RESOLUTION: ' + name);
      const dependency = found.slice(root.length + 1);
      references[name] = dependency;
      visit(dependency);
    }
  }
  for (const location of roots) visit(location);
  const files = {};
  function scan(location) {
    const path = join(root, location);
    const info = protectedPath(path, lstatSync(path).isDirectory());
    if (info.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (name !== 'node_modules') scan(join(location, name));
      }
    } else {
      files[location] = sha(readFileSync(path));
    }
  }
  for (const location of [...closure.keys()].sort()) {
    const path = join(root, location);
    if (realpathSync(path) !== path) throw Error('RECOVERY_TOOLCHAIN_ROOT_REDIRECTED');
    for (let parent = dirname(path); parent !== root; parent = dirname(parent)) protectedPath(parent, true);
    scan(location);
  }
  return { lockSha256: sha(lock), platform: process.platform, arch: process.arch,
    packages: Object.fromEntries([...closure].sort(([a], [b]) => a.localeCompare(b))), files };
}

export function summarizeToolchain({ files, ...metadata }) {
  return { ...metadata, fileCount: Object.keys(files).length, filesSha256: sha(JSON.stringify(files)) };
}

export function verifyToolchain(root, expected) {
  const actual = summarizeToolchain(fingerprintToolchain(root));
  if (!isDeepStrictEqual(actual, expected)) throw Error('RECOVERY_TOOLCHAIN_FINGERPRINT_DRIFT');
  const compiler = join(root, 'node_modules/typescript/lib/typescript.js');
  if (createRequire(join(root, 'package.json')).resolve('typescript') !== compiler) {
    throw Error('RECOVERY_TOOLCHAIN_COMPILER_RESOLUTION');
  }
  return { compiler, wrangler: join(root, 'node_modules/wrangler/wrangler-dist/cli.js') };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = fingerprintToolchain(resolve(process.argv[2]));
  console.log(JSON.stringify(process.argv[3] === '--summary' ? summarizeToolchain(result) : result, null, 2));
}
