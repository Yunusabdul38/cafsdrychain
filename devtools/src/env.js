import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
// DEVTOOLS_ENV_FILE lets a throwaway config be pointed at without going near
// the real .env.devtools.
const envPath = process.env.DEVTOOLS_ENV_FILE ?? resolve(here, '..', '.env.devtools');

/**
 * Reads .env.devtools only — never server/.env. Keeping the two apart is the
 * point: nothing configured here can reach the running application.
 */
function load() {
  let raw;
  try {
    raw = readFileSync(envPath, 'utf8');
  } catch {
    console.error(`Missing ${envPath}. Copy .env.devtools.example to .env.devtools and fill it in.`);
    process.exit(1);
  }
  const out = {};
  for (const line of raw.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    const quoted =
      (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"));
    if (quoted && v.length >= 2) {
      // Strip the pair, not every quote: a password may legitimately end in one.
      v = v.slice(1, -1);
    } else {
      // Only an unquoted value can carry a trailing comment.
      const hash = v.indexOf(' #');
      if (hash >= 0) v = v.slice(0, hash).trim();
    }
    out[m[1]] = v;
  }
  return out;
}

class BadDatabaseUrl extends Error {}

/**
 * Report at startup with something actionable, rather than letting pg throw
 * "Invalid URL" on every request with the value redacted out of the message.
 * Returns a redacted form safe to print.
 */
function checkDatabaseUrl(value) {
  const problems = [];
  const hint = (why, extra) => {
    console.error(`DATABASE_URL in .env.devtools is not usable: ${why}`);
    if (extra) for (const l of extra) console.error(`  ${l}`);
    console.error('');
    console.error('It must look like:');
    console.error('  postgresql://USER:PASSWORD@HOST:PORT/DATABASE');
    console.error('');
    console.error('Common causes:');
    console.error('  - a password containing @ : / ? # or a space. Percent-encode it:');
    console.error('    @ -> %40   : -> %3A   / -> %2F   ? -> %3F   # -> %23   space -> %20');
    console.error('  - the value still wrapped in < > or backticks from a copy/paste');
    console.error('  - a "psql " prefix left on the front');
    console.error('  - Railway\'s INTERNAL url (postgres.railway.internal), which only');
    console.error('    resolves inside Railway. Use the public/proxy url instead.');
    console.error('');
    console.error(`>>> ${why}`);
    // The detail belongs beside the summary at the end, not above the advice:
    // the advice block is tall enough to scroll the top of the message away.
    if (extra) for (const l of extra) console.error(`>>>   ${l}`);
    problems.push([why, ...(extra ?? [])].join('; '));
    throw new BadDatabaseUrl(why);
  };

  if (/^<.*>$/.test(value) || /^[`'"].*[`'"]$/.test(value)) hint('it is still wrapped in quotes or angle brackets');
  if (/^psql\s/i.test(value)) hint('it starts with "psql ". Paste only the url itself');

  let u;
  try {
    u = new URL(value);
  } catch {
    // Say what is wrong with the shape, never the value: it holds a password.
    const notes = [];
    if (value.includes('${{')) {
      notes.push('it still holds Railway variable placeholders like ${{VAR}}');
      notes.push('copy the RENDERED value from the Variables tab, not the reference');
    }
    const ws = value.search(/\s/);
    if (ws >= 0) notes.push(`there is a space or newline at character ${ws + 1}. Percent-encode it as %20, or remove it`);
    if (!value.includes('://')) notes.push('there is no "://", so the scheme is missing');
    const at = (value.match(/@/g) || []).length;
    if (at === 0) notes.push('there is no "@", so the host section is missing');
    if (at > 1) notes.push(`there are ${at} "@" characters. If one is in the password, encode it as %40`);
    for (const ch of ['[', ']', '<', '>', '`', '"', "'", '{', '}', '\\']) {
      if (value.includes(ch)) notes.push(`it contains "${ch}", which does not belong in a url`);
    }
    notes.push(`length is ${value.length} characters`);
    // A skeleton of the value: letters become x, digits become 9, and every
    // punctuation mark is kept. It shows the shape - scheme, userinfo, host,
    // port, database - without disclosing a single real character.
    const skeleton = value.replace(/[A-Za-z]/g, 'x').replace(/[0-9]/g, '9');
    notes.push(`shape is ${skeleton}`);
    notes.push('(x = a letter, 9 = a digit; punctuation is shown as-is)');
    hint('it is not a valid url', notes);
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) hint(`the scheme is "${u.protocol.replace(':', '')}", expected postgres:// or postgresql://`);
  if (!u.hostname) hint('it has no host');
  if (/\.railway\.internal$/i.test(u.hostname)) {
    console.error(`DATABASE_URL points at ${u.hostname}, which only resolves inside Railway.`);
    console.error('');
    console.error('Use the public url instead:');
    console.error('  Railway -> your Postgres service -> Variables tab');
    console.error('  -> copy DATABASE_PUBLIC_URL (host ends in .proxy.rlwy.net)');
    console.error('');
    console.error('If that variable is missing, open the service\'s Settings tab and');
    console.error('enable public networking (TCP proxy) first.');
    throw new BadDatabaseUrl(
      `host ${u.hostname} only resolves inside Railway. Enable the TCP proxy and use DATABASE_PUBLIC_URL`
    );
  }
  if (!u.pathname || u.pathname === '/') hint('it names no database after the host');

  return `${u.protocol}//${u.username ? u.username + ':***@' : ''}${u.hostname}:${u.port || 5432}${u.pathname}`;
}

const e = load();

// A key here would make the dashboard able to sign, which is exactly what it
// must not be able to do. Fail loudly rather than quietly becoming writable.
for (const banned of ['RELAYER_PRIVATE_KEY', 'WALLET_MASTER_MNEMONIC', 'WALLET_MASTER_SEED']) {
  if (e[banned]) {
    console.error(`${banned} is set in .env.devtools. This dashboard is read-only, so remove it.`);
    process.exit(1);
  }
}

export const env = {
  DATABASE_URL: e.DATABASE_URL,
  RPC_URL: e.RPC_URL,
  CHAIN_ID: Number(e.CHAIN_ID || 8453),
  ROLE_MANAGER_ADDRESS: e.ROLE_MANAGER_ADDRESS,
  BATCH_REGISTRY_ADDRESS: e.BATCH_REGISTRY_ADDRESS,
  FORWARDER_ADDRESS: e.FORWARDER_ADDRESS,
  RELAYER_ADDRESS: e.RELAYER_ADDRESS || null,
  RELAYER_LOW_BALANCE: Number(e.RELAYER_LOW_BALANCE || 0.01),
  PORT: Number(e.PORT || 4500),
};

for (const k of ['DATABASE_URL', 'RPC_URL', 'BATCH_REGISTRY_ADDRESS', 'ROLE_MANAGER_ADDRESS']) {
  if (!env[k]) {
    console.error(`${k} is required in .env.devtools`);
    process.exit(1);
  }
}

/**
 * A broken DATABASE_URL must not stop the server. The chain panels still work
 * without it, and the dashboard showing the reason beats a dead port and an
 * empty browser tab.
 */
let summary = null;
let urlError = null;
try {
  summary = checkDatabaseUrl(env.DATABASE_URL);
} catch (err) {
  if (!(err instanceof BadDatabaseUrl)) throw err;
  urlError = err.message;
  console.error('');
  console.error('Starting anyway so the dashboard can show this. Chain panels will work.');
}
export const dbSummary = summary;
export const dbUrlError = urlError;
