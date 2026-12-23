// Prisma's rule for extensions now that Prisma ORM 8 is generally available: @prisma/orm-postgres is in both
// dependencies and peerDependencies with the same caret range on 8.x (such as ^8.0.1), so one release covers later
// 8.x versions. Every @prisma/orm-* package uses that one range, so the tests run against a single Prisma version.
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const errors = [];
const ranges = new Set();
const required = '@prisma/orm-postgres';

for (const field of ['dependencies', 'peerDependencies']) {
  if (!pkg[field]?.[required]) errors.push(`${required} must be in ${field}.`);
}
if (pkg.optionalDependencies && Object.keys(pkg.optionalDependencies).some((n) => n.startsWith('@prisma/orm-'))) {
  errors.push('@prisma/orm-* packages must not be optional dependencies.');
}
for (const field of ['dependencies', 'peerDependencies', 'devDependencies']) {
  for (const [name, range] of Object.entries(pkg[field] ?? {})) {
    if (!name.startsWith('@prisma/orm-')) continue;
    if (!/^\^8\.\d+\.\d+$/.test(range)) errors.push(`${field}.${name} is "${range}", not a caret range on 8.x such as ^8.0.1.`);
    ranges.add(range);
  }
}
if (ranges.size > 1) errors.push(`@prisma/orm-* packages use more than one range: ${[...ranges].join(', ')}.`);
if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`Prisma ranges OK: ${[...ranges].join(', ')}`);
