import { parseArgs } from 'node:util';
import { provisionTenant } from './provision.js';
import { readSecret } from './secret-input.js';

const { values } = parseArgs({
  options: {
    slug: { type: 'string' },
    name: { type: 'string' },
    'admin-email': { type: 'string' },
    'admin-name': { type: 'string' },
    'super-admin': { type: 'boolean', default: false },
  },
});
const url = process.env.DATABASE_ADMIN_URL;
// From SI_ADMIN_PASSWORD (in Docker Compose that is environment/api.env), or asked for on a terminal (`exec -it`).
const fromEnv = Boolean(process.env.SI_ADMIN_PASSWORD);
const usage =
  'Usage: SI_ADMIN_PASSWORD=… pnpm --filter @si/api tenant:create --slug acme --name "Acme" --admin-email you@acme.com --admin-name "Your Name" [--super-admin]';
if (!url || !values.slug || !values.name || !values['admin-email'] || !values['admin-name']) {
  console.error(usage);
  process.exit(1);
}
const password = await readSecret(
  'SI_ADMIN_PASSWORD',
  'Password for the first admin (14+ characters, letters and numbers)',
);
if (!password) {
  console.error(usage);
  process.exit(1);
}
const r = await provisionTenant(url, {
  slug: values.slug,
  name: values.name,
  admin: {
    email: values['admin-email'],
    name: values['admin-name'],
    password,
    roles: values['super-admin'] ? ['super_admin'] : ['tenant_admin'],
  },
});
console.log(`Tenant ${values.slug} created (${r.tenantId}).`);
console.log(
  `Sign in with workspace "${values.slug}", e-mail ${values['admin-email'].toLowerCase()} and ` +
    (fromEnv
      ? 'the SI_ADMIN_PASSWORD value (from environment/api.env when run through Docker Compose)'
      : 'the password you just typed') +
    ', then enrol an authenticator app.',
);
