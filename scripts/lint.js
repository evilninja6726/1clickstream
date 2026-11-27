#!/usr/bin/env node
'use strict';

/**
 * Static syntax, manifest, and security-sink linter for 1ClickStream (`npm run lint`).
 * - Validates JavaScript syntax via `vm.Script` compilation check across all source files
 * - Validates all JSON config files
 * - Enforces zero `eval()`, `new Function()`, or `vm2` usage in application code
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.agents',
  'graphify-out',
  '.streams_cache',
  'strix_runs'
]);

const jsFiles = [];
const jsonFiles = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.cache')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.name.endsWith('.js')) {
      jsFiles.push(full);
    } else if (entry.name.endsWith('.json')) {
      jsonFiles.push(full);
    }
  }
}

walk(ROOT);

let errors = 0;

for (const file of jsFiles) {
  const rel = path.relative(ROOT, file);
  const raw = fs.readFileSync(file, 'utf8');
  const strippedShebang = raw.startsWith('#!') ? raw.replace(/^#!.*\r?\n/, '') : raw;

  try {
    new vm.Script(strippedShebang, { filename: rel });
  } catch (err) {
    console.error(`[SYNTAX ERROR] ${rel}: ${err.message}`);
    errors++;
  }

  // Enforce zero dynamic code execution in production modules (ignoring comments)
  if (!rel.startsWith('scripts/') && !rel.startsWith('tests/')) {
    const codeWithoutComments = strippedShebang
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    if (
      /\beval\s*\(/.test(codeWithoutComments) ||
      /\bnew\s+Function\s*\(/.test(codeWithoutComments)
    ) {
      console.error(`[SECURITY ERROR] ${rel}: Forbidden eval() or new Function() detected`);
      errors++;
    }
    if (/require\(\s*['"]vm2['"]\s*\)/.test(codeWithoutComments)) {
      console.error(`[SECURITY ERROR] ${rel}: Deprecated/vulnerable vm2 import detected`);
      errors++;
    }
  }
}

for (const file of jsonFiles) {
  const rel = path.relative(ROOT, file);
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`[JSON ERROR] ${rel}: ${err.message}`);
    errors++;
  }
}

if (errors > 0) {
  console.error(`\nLint failed with ${errors} error(s).`);
  process.exit(1);
}

console.log(
  `Lint passed: verified ${jsFiles.length} JS file(s) and ${jsonFiles.length} JSON file(s) with 0 errors.`
);
