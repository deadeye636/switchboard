'use strict';
// #993 — two build jobs wrote a file of one name, and the merged download kept one of them without a word.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { collectAssets } = require('../scripts/collect-release-assets');

const root = (...p) => path.join(__dirname, '..', ...p);

function setup(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-release-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const rel of files) {
    const file = path.join(dir, 'downloads', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rel);
  }
  return { from: path.join(dir, 'downloads'), to: path.join(dir, 'dist') };
}

test('the files of all artifacts end up in one folder', (t) => {
  const { from, to } = setup(t, ['dist-linux-x64/app-x64.pacman', 'dist-linux-x64/latest-linux.yml',
    'dist-linux-arm64/app-aarch64.pacman', 'dist-linux-arm64/latest-linux-arm64.yml']);
  const expected = ['app-aarch64.pacman', 'app-x64.pacman', 'latest-linux-arm64.yml', 'latest-linux.yml'];
  assert.deepEqual(collectAssets(from, to), expected);
  assert.deepEqual(fs.readdirSync(to).sort(), expected);
});

test('a single artifact, downloaded without a folder of its own, is collected too', (t) => {
  const { from, to } = setup(t, ['Setup.exe', 'latest.yml']);
  assert.deepEqual(collectAssets(from, to), ['Setup.exe', 'latest.yml']);
});

test('two artifacts with one file name fail, every such name is listed, and nothing is collected', (t) => {
  const { from, to } = setup(t, ['dist-linux-x64/app.pacman', 'dist-linux-x64/latest-linux.yml',
    'dist-linux-arm64/app.pacman', 'dist-linux-arm64/latest-linux.yml']);
  const res = spawnSync(process.execPath, [root('scripts', 'collect-release-assets.js'), from, to], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  for (const part of ['app.pacman', 'latest-linux.yml', 'dist-linux-x64', 'dist-linux-arm64']) {
    assert.ok(res.stderr.includes(part), `the message does not name ${part}`);
  }
  assert.ok(!fs.existsSync(to));
});

test('names that differ only in case are one name', (t) => {
  const { from, to } = setup(t, ['one/App.pacman', 'two/app.pacman']);
  assert.throws(() => collectAssets(from, to), /share a file name/);
  assert.ok(!fs.existsSync(to));
});

test('a file already in the output folder is not replaced, and nothing is moved', (t) => {
  const { from, to } = setup(t, ['one/App.pacman', 'one/latest.yml']);
  fs.mkdirSync(to);
  fs.writeFileSync(path.join(to, 'app.pacman'), 'kept');
  const res = spawnSync(process.execPath, [root('scripts', 'collect-release-assets.js'), from, to], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.ok(res.stderr.includes('app.pacman'));
  assert.deepEqual(fs.readdirSync(to), ['app.pacman']);
  assert.equal(fs.readFileSync(path.join(to, 'app.pacman'), 'utf8'), 'kept');
  assert.deepEqual(fs.readdirSync(path.join(from, 'one')).sort(), ['App.pacman', 'latest.yml']);
});

test('a missing download folder fails like an empty one', (t) => {
  const { from, to } = setup(t, []);
  assert.throws(() => collectAssets(from, to), /no artifact files/);
});

test('an empty download fails', (t) => {
  const { from, to } = setup(t, []);
  fs.mkdirSync(from);
  assert.throws(() => collectAssets(from, to), /no artifact files/);
});

test('the publish job keeps the artifacts apart and collects them through the script', () => {
  const ci = fs.readFileSync(root('.github', 'workflows', 'build.yml'), 'utf8');
  const publish = ci.slice(ci.indexOf('\n  publish:'));
  assert.ok(!/^\s*merge-multiple:/m.test(publish), 'a merged download loses a clash before it can be seen');
  assert.match(publish, /path: downloads\b/);
  const collect = publish.indexOf('node scripts/collect-release-assets.js downloads dist');
  assert.ok(collect > 0 && collect < publish.indexOf('gh release create'));
});

test('the pacman file name carries the architecture and the package name stays', () => {
  const { pacman } = JSON.parse(fs.readFileSync(root('package.json'), 'utf8')).build;
  assert.match(pacman.artifactName, /\$\{arch\}/);
  assert.equal(pacman.packageName, 'switchboard-doctly');
});
