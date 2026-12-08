'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const cache = path.join(root, '.pkg-cache');
fs.mkdirSync(dist, { recursive: true });
fs.mkdirSync(cache, { recursive: true });

const pkgBin = path.join(root, 'node_modules', '@yao-pkg', 'pkg', 'lib-es5', 'bin.js');
const build = spawnSync(
  process.execPath,
  [
    pkgBin,
    '.',
    '--targets',
    'node22-win-x64',
    '--output',
    path.join('dist', 'SnapLocal.exe'),
  ],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, PKG_CACHE_PATH: cache },
  }
);
if (build.error) {
  console.error(build.error);
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status || 1);

const patch = spawnSync(process.execPath, [path.join(__dirname, 'patch-icon.js')], {
  cwd: root,
  stdio: 'inherit',
});
process.exit(patch.status || 0);
