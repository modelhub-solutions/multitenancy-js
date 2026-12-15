// Prisma's rule for extensions while Prisma 8 is a release candidate: every @prisma/orm-* package is a peer or
// development dependency at one exact version, never a range and never an ordinary dependency.
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const errors = [];
const versions = new Set();
for (const field of ['dependencies', 'optionalDependencies']) {
  for (const name of Object.keys(pkg[field] ?? {})) {
    if (name.startsWith('@prisma/orm-')) errors.push(`${name} is in ${field}; make it a peer and dev dependency.`);
  }
}
for (const field of ['peerDependencies', 'devDependencies']) {
  for (const [name, range] of Object.entries(pkg[field] ?? {})) {
    if (!name.startsWith('@prisma/orm-')) continue;
    if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(range)) errors.push(`${field}.${name} is "${range}", not an exact version.`);
    versions.add(range);
  }
}
for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
  if (name.startsWith('@prisma/orm-') && pkg.devDependencies?.[name] !== range) {
    errors.push(`${name} must be a dev dependency at ${range} too.`);
  }
}
if (versions.size > 1) errors.push(`@prisma/orm-* packages use more than one version: ${[...versions].join(', ')}.`);
if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`Prisma pins OK: ${[...versions].join(', ')}`);
