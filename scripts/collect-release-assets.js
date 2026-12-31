#!/usr/bin/env node
'use strict';
// Collects the artifacts of all build jobs into the one folder `gh release create` reads (#993).
//
// The `publish` job of `.github/workflows/build.yml` downloads every artifact into a folder of its own. Merging them
// while downloading lets one file replace another of the same name without a word, so the names are compared here
// first, and two files with one name stop the release before anything is moved.
//
// The download folder is walked in full, so the layout inside it does not matter: with a single artifact
// download-artifact writes the files directly into it, with several it makes one folder per artifact.
//
// Usage: node scripts/collect-release-assets.js <downloadDir> <outDir>

const fs = require('fs');
const path = require('path');

function filesUnder(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(file));
    else files.push(file);
  }
  return files;
}

function collectAssets(from, to) {
  // Lower case: names that differ only in case are one file on Windows and macOS.
  const byName = new Map();
  for (const file of fs.existsSync(from) ? filesUnder(from) : []) {
    const key = path.basename(file).toLowerCase();
    byName.set(key, [...(byName.get(key) || []), file]);
  }
  if (!byName.size) throw new Error(`no artifact files under ${from}`);

  const clashes = [...byName.values()].filter((files) => files.length > 1);
  if (clashes.length) {
    const lines = clashes.map((files) => `  ${path.basename(files[0])}: ${files.join(', ')}`);
    throw new Error(`two artifacts share a file name, so a release would hold only one of them:\n${lines.join('\n')}`);
  }

  // A rename replaces an existing file without a word, the same loss one folder later.
  const taken = (fs.existsSync(to) ? fs.readdirSync(to) : []).filter((name) => byName.has(name.toLowerCase()));
  if (taken.length) throw new Error(`already in ${to}, and would be replaced: ${taken.join(', ')}`);

  fs.mkdirSync(to, { recursive: true });
  const names = [];
  for (const [file] of byName.values()) {
    const name = path.basename(file);
    fs.renameSync(file, path.join(to, name));
    names.push(name);
  }
  return names.sort();
}

module.exports = { collectAssets };

if (require.main === module) {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) {
    console.error('usage: node scripts/collect-release-assets.js <downloadDir> <outDir>');
    process.exit(2);
  }
  try {
    const names = collectAssets(from, to);
    console.log(`collected ${names.length} release asset(s):\n  ${names.join('\n  ')}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
