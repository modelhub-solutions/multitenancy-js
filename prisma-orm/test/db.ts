import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import type { Contract } from './prisma/contract.d.js';
import contractJson from './prisma/contract.json' with { type: 'json' };
import { DATABASE_URL } from './pg-server.js';

export const contract = contractFromJson<Contract>(contractJson);
export { DATABASE_URL };

export const NORTHFIELD = 'northfield-vets';
export const RIVERSIDE = 'riverside-animal-care';
export const LEEDS = 'leeds';
export const YORK = 'york';

/** A client with no tenant rules, for seeding and for checking what really reached the database. */
export function plainClient() {
  return postgres({ contract, url: DATABASE_URL });
}
