import pg from 'pg';
import { env, dbUrlError } from './env.js';

/**
 * Every statement runs in a read-only transaction. Even a mistake in a query
 * written later cannot modify production data.
 */
/**
 * Hosted Postgres needs TLS; a local one usually refuses it outright. Decide
 * from the host and from sslmode, not from whether the string happens to spell
 * "localhost" - 127.0.0.1 is the same machine and was being handed SSL.
 */
function sslFor(url) {
  const u = new URL(url);
  const mode = u.searchParams.get('sslmode');
  if (mode === 'disable') return false;
  if (mode) return { rejectUnauthorized: false };
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  return loopback ? false : { rejectUnauthorized: false };
}

const pool = dbUrlError
  ? null
  : new pg.Pool({
      connectionString: env.DATABASE_URL,
      ssl: sslFor(env.DATABASE_URL),
      max: 4,
    });
pool?.on('connect', (c) => {
  // Unhandled here would terminate the process, which is a harsh end for a
  // dashboard. If it fails the connection is unusable anyway and the query
  // that follows reports it.
  c.query('SET default_transaction_read_only = on').catch((err) => {
    // The connection is destroyed rather than kept: a client that is not
    // read-only would quietly undo the guarantee this file is built on, and a
    // dashboard that stops working is better than one that could write.
    console.error(`could not set the connection read-only, dropping it: ${err.message}`);
    c.end().catch(() => {});
  });
});

const q = async (text, params) => {
  // Fail with the reason the url is unusable, not with pg's "Invalid URL",
  // which redacts the value out of its own message.
  if (!pool) throw new Error(dbUrlError);
  return (await pool.query(text, params)).rows;
};

/** Batches whose chain record is behind, with the operator wallet that must sign. */
export const batchesBehind = () =>
  q(`SELECT b."batchId", b.product, b.stage, b.location, b."chainStatus", b."txHash",
            b."metadataHash", b."freshWeight", b."finalWeight", b."createdAt", b."updatedAt",
            u.name AS operator, u.status AS "operatorStatus", w.address AS wallet
       FROM "Batch" b
       JOIN "User" u ON u.id = b."operatorId"
       LEFT JOIN "Wallet" w ON w."userId" = u.id
      WHERE b."chainStatus" <> 'CONFIRMED'
      ORDER BY b."createdAt" ASC`);

/**
 * Wallets to check roles for. Admins are listed too, but flagged, because
 * grantOperatorRoles only ever runs for operators: an admin with no roles is
 * the expected state, and alerting on it was a permanent false critical.
 */
export const operatorWallets = () =>
  q(`SELECT u.name, u.role, u.status, u.location, w.address, w.index,
            (u.role = 'OPERATOR') AS "needsRoles"
       FROM "User" u
       JOIN "Wallet" w ON w."userId" = u.id
      WHERE u.status <> 'INACTIVE'
      ORDER BY u.role DESC, u.name ASC`);

/** Payments that have sat unresolved long enough to be worth a look. */
export const stuckPayments = () =>
  q(`SELECT p.reference, p.amount, p.currency, p.status, p.provider, p."createdAt",
            b."batchId", b.stage, b.location
       FROM "Payment" p
       JOIN "Batch" b ON b.id = p."batchId"
      WHERE p.status = 'PENDING' AND p."createdAt" < now() - interval '2 hours'
      ORDER BY p."createdAt" ASC`);

export const counts = async () => ({
  byStage: await q(`SELECT stage, count(*)::int AS n FROM "Batch" GROUP BY stage`),
  byChain: await q(`SELECT "chainStatus", count(*)::int AS n FROM "Batch" GROUP BY "chainStatus"`),
  last24h: (await q(`SELECT count(*)::int AS n FROM "Batch" WHERE "createdAt" > now() - interval '24 hours'`))[0].n,
  oldestBehind: (await q(
    `SELECT min("createdAt") AS t FROM "Batch" WHERE "chainStatus" <> 'CONFIRMED'`
  ))[0].t,
});

/**
 * How much came through, over three windows.
 *
 * Counted from the batch's own timestamps rather than from events, so a batch
 * registered last week and dried today is counted in the window where each
 * thing actually happened.
 */
export const throughput = () =>
  q(`SELECT
       count(*) FILTER (WHERE "createdAt"  > now() - interval '24 hours')::int AS "registered24h",
       count(*) FILTER (WHERE "createdAt"  > now() - interval '7 days')::int   AS "registered7d",
       count(*) FILTER (WHERE "createdAt"  > now() - interval '30 days')::int  AS "registered30d",
       count(*) FILTER (WHERE "dryingEnd"  > now() - interval '24 hours')::int AS "dried24h",
       count(*) FILTER (WHERE "dryingEnd"  > now() - interval '7 days')::int   AS "dried7d",
       coalesce(sum("freshWeight") FILTER (WHERE "createdAt" > now() - interval '24 hours'), 0) AS "freshKg24h",
       coalesce(sum("freshWeight") FILTER (WHERE "createdAt" > now() - interval '7 days'), 0)   AS "freshKg7d",
       coalesce(sum("finalWeight") FILTER (WHERE "dryingEnd" > now() - interval '7 days'), 0)   AS "driedKg7d"
     FROM "Batch"`).then((r) => r[0]);

/** Batches registered in the window, newest first, with who recorded them. */
export const recentBatches = (days = 7) =>
  q(`SELECT b."batchId", b.product, b.category, b.stage, b.location,
            b."freshWeight", b."finalWeight", b.moisture, b.quality,
            b."chainStatus", b."createdAt", b."dryingStart", b."dryingEnd",
            u.name AS operator,
            p.status AS "paymentStatus", p.amount AS "paymentAmount"
       FROM "Batch" b
       JOIN "User" u ON u.id = b."operatorId"
       LEFT JOIN "Payment" p ON p."batchId" = b.id
      WHERE b."createdAt" > now() - ($1 || ' days')::interval
      ORDER BY b."createdAt" DESC
      LIMIT 100`, [String(days)]);

/** Everything that happened in the window, whoever did it. */
export const recentActivity = (days = 7) =>
  q(`SELECT e.title, e.stage, e.actor, e.note, e."createdAt", e."chainStatus",
            b."batchId", b.product, b.location
       FROM "BatchEvent" e
       JOIN "Batch" b ON b.id = e."batchId"
      WHERE e."createdAt" > now() - ($1 || ' days')::interval
      ORDER BY e."createdAt" DESC
      LIMIT 100`, [String(days)]);

/** Who recorded what, over the window. */
export const byOperator = (days = 7) =>
  q(`SELECT u.name AS operator, u.location,
            count(*)::int AS batches,
            coalesce(sum(b."freshWeight"), 0) AS "freshKg",
            coalesce(sum(b."finalWeight"), 0) AS "driedKg",
            count(*) FILTER (WHERE b."chainStatus" <> 'CONFIRMED')::int AS "offChain"
       FROM "Batch" b
       JOIN "User" u ON u.id = b."operatorId"
      WHERE b."createdAt" > now() - ($1 || ' days')::interval
      GROUP BY u.name, u.location
      ORDER BY count(*) DESC`, [String(days)]);

/** Throughput per hub, over the window. */
export const byHub = (days = 7) =>
  q(`SELECT b.location AS hub,
            count(*)::int AS batches,
            coalesce(sum(b."freshWeight"), 0) AS "freshKg",
            coalesce(sum(b."finalWeight"), 0) AS "driedKg",
            count(DISTINCT b."operatorId")::int AS operators
       FROM "Batch" b
      WHERE b."createdAt" > now() - ($1 || ' days')::interval
      GROUP BY b.location
      ORDER BY count(*) DESC`, [String(days)]);

export const close = () => pool?.end() ?? Promise.resolve();
