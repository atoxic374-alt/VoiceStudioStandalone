'use strict';
// `npm run check`: reads every script of the project without running it.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const files = ['server.js', 'humanBehaviorModule.js', 'mediaTransport.js'];
for (const folder of ['public', 'scripts', 'test']) {
  for (const file of fs.readdirSync(path.join(root, folder), { recursive: true })) if (file.endsWith('.js')) files.push(path.join(folder, file));
}
const broken = files.filter((file) => spawnSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' }).status !== 0);
console.log(broken.length ? `Broken: ${broken.join(', ')}` : `${files.length} scripts checked, no errors.`);
process.exitCode = broken.length ? 1 : 0;
