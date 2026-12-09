// Build the public distribution and archive hidden sourcemaps separately.
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const root = await realpath(resolve(frontend, '..'));
const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i], value = process.argv[i+1];
  if (!['--outDir','--sourcemap-dir'].includes(name) || !value || value.startsWith('--') || args.has(name))
    throw new Error('Usage: npm run build -- [--outDir path] [--sourcemap-dir private-path]');
  args.set(name, value);
}

function within(path, base) {
  const rel = relative(base, path);
  return !rel || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

// Resolve symlinked ancestors even if the leaf directory has not been created.
async function realDestination(path) {
  try { return await realpath(path); }
  catch (err) {
    if (err.code !== 'ENOENT' || dirname(path) === path) throw err;
    return join(await realDestination(dirname(path)), basename(path));
  }
}

const staticRoot = await realDestination(join(root, 'static'));
const defaultDist = join(staticRoot, 'dist');
const requestedDist = resolve(frontend, args.get('--outDir') || '../static/dist');
const dist = await realDestination(requestedDist);
if (requestedDist === join(root, 'static', 'dist') && dist !== defaultDist)
  throw new Error('The default output directory must not redirect elsewhere.');
const archive = await realDestination(resolve(frontend, args.get('--sourcemap-dir') ||
  process.env.DIRECTOR_SOURCEMAP_DIR || '../.private-sourcemaps'));
if (within(archive, staticRoot) || within(archive, dist) || within(dist, archive) ||
    within(staticRoot, archive) || within(root, dist) || (within(dist, staticRoot) && dist !== join(staticRoot, 'dist'))) {
  throw new Error('Use a dedicated build directory and a private sourcemap archive outside the public tree.');
}

const marker = '.director-build';
if (args.has('--outDir') && dist !== join(staticRoot, 'dist')) {
  const prior = await readdir(dist).catch(err => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  if (prior.length && !prior.includes(marker)) throw new Error('Custom build directory must be empty or a previous Director build.');
}

execFileSync(process.execPath, [join(frontend, 'node_modules/typescript/bin/tsc'), '-b'], {cwd:frontend, stdio:'inherit'});
await build({root:frontend, build:{outDir:dist, sourcemap:'hidden'}});
const assets = join(dist, 'assets');
const maps = (await readdir(assets, {withFileTypes:true}))
  .filter(entry => entry.isFile() && entry.name.endsWith('.js.map')).map(entry => entry.name).sort();
if (!maps.length) throw new Error('No hidden sourcemaps were generated.');
let sha = '000000000000';
try {
  const gitSha = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {cwd:root, encoding:'utf8', stdio:['ignore','pipe','ignore']}).trim();
  if (/^[0-9a-f]{12,40}$/.test(gitSha)) sha = gitSha;
} catch {
  // Exported ZIP / non-git builds fall back to a deterministic zero hash.
}
if (!/^[0-9a-f]{12,40}$/.test(sha)) throw new Error('Could not identify the source commit.');
await mkdir(archive, {recursive:true, mode:0o700});
const versionDir = join(archive, sha);
await mkdir(versionDir, {recursive:true, mode:0o700});
if (!within(await realpath(versionDir), archive)) throw new Error('Sourcemap version directory escapes the private archive.');
const saved = await mkdtemp(join(versionDir, 'build-'));
for (const name of maps) {
  const file = join(assets, name);
  await writeFile(join(saved, name), await readFile(file), {mode:0o600, flag:'wx'});
}
await writeFile(join(saved, 'manifest.json'), JSON.stringify({sourceCommit:sha, assets:maps.map(x=>x.slice(0,-4))}, null, 2) + '\n',
  {mode:0o600, flag:'wx'});
for (const name of maps) await unlink(join(assets, name));
await writeFile(join(dist, marker), 'Director build output\n');
console.log('Archived hidden sourcemaps privately: ' + saved);
