// Copies the server, the web app and the Electron files into build/app,
// which electron-builder packages. The web version is left untouched.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(desktop, '..');
const out = path.join(desktop, 'build', 'app');
const pkg = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'));

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.cpSync(path.join(repo, 'server'), path.join(out, 'server'), { recursive: true });
fs.cpSync(path.join(repo, 'public'), path.join(out, 'public'), { recursive: true });
fs.copyFileSync(path.join(desktop, 'src', 'main.mjs'), path.join(out, 'main.mjs'));
fs.copyFileSync(path.join(desktop, 'src', 'preload.cjs'), path.join(out, 'preload.cjs'));
fs.copyFileSync(path.join(desktop, 'resources', 'icon.png'), path.join(out, 'icon.png'));
fs.writeFileSync(path.join(out, 'package.json'), `${JSON.stringify({
  name: 'bookmarks',
  productName: pkg.build.productName,
  version: pkg.version,
  description: pkg.description,
  author: pkg.author,
  license: pkg.license,
  main: 'main.mjs',
  type: 'module',
}, null, 2)}\n`);
console.log(`Staged the app in ${path.relative(repo, out)}`);
