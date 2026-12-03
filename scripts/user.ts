/**
 * Manage dashboard users.
 *   npm run user:add -- you@example.com        (prompts for a password)
 *   npm run user:password -- you@example.com   (reset a password; signs out their sessions)
 * The password can also come from SPECTRE_PASSWORD, for scripted setups.
 */
import { createInterface } from 'node:readline/promises';
import { hashPassword, validatePassword } from '../src/auth.ts';
import { Store } from '../src/store.ts';

try {
  process.loadEnvFile('.env');
} catch {}

const [command, email] = process.argv.slice(2);
if (!['add', 'password'].includes(command) || !email || !/^[^@\s]+@[^@\s]+$/.test(email)) {
  console.error('Usage: npm run user:add -- email   |   npm run user:password -- email');
  process.exit(1);
}

async function askPassword(): Promise<string> {
  if (process.env.SPECTRE_PASSWORD) return process.env.SPECTRE_PASSWORD;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const pw = await rl.question('Password (min 12 characters): ');
  rl.close();
  return pw;
}

const store = new Store(process.env.DB_PATH || 'data/spectre.db');
const password = await askPassword();
const problem = validatePassword(password);
if (problem) {
  console.error(problem);
  process.exit(1);
}
const hash = await hashPassword(password);

if (command === 'add') {
  if (store.getUserByEmail(email)) {
    console.error(`${email} already exists; use user:password to reset it`);
    process.exit(1);
  }
  store.createUser(email, hash);
  store.audit(null, 'user.create', { email, via: 'cli' });
  console.log(`Created ${email}`);
} else {
  const user = store.getUserByEmail(email);
  if (!user) {
    console.error(`No user ${email}`);
    process.exit(1);
  }
  store.setUserPassword(email, hash);
  store.deleteUserSessions(user.id);
  store.audit(null, 'user.password_reset', { email, via: 'cli' });
  console.log(`Password updated for ${email}; their existing sessions were signed out`);
}
store.close();
