import { cp, mkdir, chmod, copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import pkg from '../package.json' with { type: 'json' };
await mkdir('src-tauri/resources', { recursive: true });
await rm('src-tauri/resources/web', { recursive: true, force: true });
await cp('dist', 'src-tauri/resources/web', { recursive: true, force: true });
await copyFile('dist-server/server.mjs', 'src-tauri/resources/server.mjs');
await copyFile('dist-server/cli.mjs', 'src-tauri/resources/cli.mjs');
await copyFile('dist-server/install-cli.mjs', 'src-tauri/resources/install-cli.mjs');
// Library worker and semantic runtime. The model downloads only when enabled.
for (const file of ['library-thread.mjs', 'semantic-worker.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) await copyFile(`dist-server/${file}`, `src-tauri/resources/${file}`);
await copyFile('bin/sessiongraph.mjs', 'src-tauri/resources/cli-launcher.mjs');
const hash = createHash('sha256');
if (process.platform === 'darwin') hash.update(await readFile('dist-server/semantic-pairs'));
for (const file of ['dist-server/cli.mjs', 'dist-server/server.mjs', 'dist-server/install-cli.mjs', 'dist-server/library-thread.mjs', 'dist-server/semantic-worker.mjs', 'dist-server/ort-wasm-simd-threaded.mjs', 'bin/sessiongraph.mjs', 'dist/index.html']) hash.update(await readFile(file));
await writeFile('src-tauri/resources/cli-package.json', JSON.stringify({ version: pkg.version, buildID: hash.digest('hex') }));
await copyFile('LICENSE', 'src-tauri/resources/LICENSE');
await copyFile(process.execPath, `src-tauri/resources/${process.platform === 'win32' ? 'node.exe' : 'node'}`);
if (process.platform !== 'win32') await chmod('src-tauri/resources/node', 0o755);
// The distributable includes its own runtime; installed apps never require Node.
if (process.platform === 'darwin') {
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', 'src-tauri/resources/node']);
  await copyFile('dist-server/semantic-pairs', 'src-tauri/resources/semantic-pairs');
  await chmod('src-tauri/resources/semantic-pairs', 0o755);
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', 'src-tauri/resources/semantic-pairs']);
}
