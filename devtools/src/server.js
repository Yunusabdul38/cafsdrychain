import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { env, dbSummary, dbUrlError } from './env.js';
import {
  batchesBehind, counts, operatorWallets, stuckPayments, close,
  throughput, recentBatches, recentActivity, byOperator, byHub,
} from './db.js';
import { chainHealth, diagnoseBatch, roleReport } from './chain.js';

const here = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.static(resolve(here, '..', 'public')));

// Each report makes several RPC calls per batch and per operator. Without a
// short cache, two open tabs would rate-limit the endpoint on their own.
let cache = { at: 0, data: null };
let inFlight = null;
const TTL_MS = 20_000;

async function buildReport() {
  // The database and the chain fail independently. One being down should not
  // blank the panels fed by the other, which is how a connection problem ended
  // up showing as an empty page instead of a reason.
  let dbError = null;
  let behind = [], wallets = [], payments = [];
  let totals = { byStage: [], byChain: [], last24h: 0, oldestBehind: null };
  let chainError = null;
  const [chain, dbResult] = await Promise.all([
    chainHealth().catch((err) => { chainError = err.message; return { rpc: { ok: false, error: err.message } }; }),
    Promise.all([
      batchesBehind(), operatorWallets(), stuckPayments(), counts(),
      throughput(), recentBatches(7), recentActivity(7), byOperator(7), byHub(7),
    ]).catch((err) => { dbError = err.message; return null; }),
  ]);
  let flow = null, recent = [], activity = [], operators = [], hubs = [];
  if (dbResult) {
    [behind, wallets, payments, totals, flow, recent, activity, operators, hubs] = dbResult;
  }

  // Each of these reads the chain. A transient RPC error should cost its own
  // panel, not the whole report.
  const diagnosed = [];
  for (const b of behind) {
    try {
      diagnosed.push(await diagnoseBatch(b));
    } catch (err) {
      chainError ??= err.message;
      diagnosed.push({ batchId: b.batchId, product: b.product, stage: b.stage,
        operator: b.operator, createdAt: b.createdAt, chainStateName: 'unknown',
        ok: false, unreachable: true,
        reason: `could not read the chain: ${err.message}` });
    }
  }
  const roles = await roleReport(wallets).catch((err) => {
    chainError ??= err.message;
    return [];
  });

  // Group identical revert reasons: one shared cause across many batches is a
  // deployment or permission problem, not a batch problem.
  const byReason = {};
  // Unreachable rows are excluded: they all share one cause, already reported
  // as "cannot read the chain", and grouping them would raise an alert per
  // batch for a single outage.
  for (const d of diagnosed.filter((d) => d.ok === false && !d.unreachable)) {
    (byReason[d.reason] ??= []).push(d.batchId);
  }

  const alerts = [];
  if (dbError) alerts.push({ level: 'critical', text: 'Cannot read the database', detail: dbError });
  if (chainError) alerts.push({ level: 'critical', text: 'Cannot read the chain', detail: chainError });
  // Only a mismatch, not an unreachable node: that is already reported as
  // "cannot read the chain", and without a reply there is no id to name.
  if (chain.rpc?.ok === false && chain.rpc.chainId !== undefined) {
    alerts.push({
      level: 'critical',
      text: `RPC reports chain ${chain.rpc.chainId}, expected ${chain.rpc.expected}`,
    });
  }
  if (chain.paused?.value) alerts.push({ level: 'critical', text: 'The registry is paused — every write reverts' });
  if (chain.trustsForwarder && chain.trustsForwarder.ok === false) alerts.push({ level: 'critical', text: 'The registry does not trust the configured forwarder' });
  if (chain.relayer && !chain.relayer.ok) alerts.push({ level: 'critical', text: `Relayer balance ${chain.relayer.eth} ETH is below ${env.RELAYER_LOW_BALANCE}` });
  if (chain.relayer?.stuck > 0) alerts.push({ level: 'critical', text: `${chain.relayer.stuck} relayer transaction(s) stuck pending` });
  for (const [reason, ids] of Object.entries(byReason)) {
    alerts.push({
      level: ids.length > 1 ? 'critical' : 'warn',
      text: `${ids.length} batch(es) failing with ${reason}`,
      detail: ids.join(', '),
    });
  }
  const missingRoles = roles.filter((r) => r.needsRoles && !r.ok && !r.unknown);
  if (missingRoles.length) {
    alerts.push({
      level: 'critical',
      text: `${missingRoles.length} wallet(s) are missing roles on this RoleManager`,
      detail: missingRoles.map((r) => r.name).join(', '),
    });
  }
  if (payments.length) alerts.push({ level: 'warn', text: `${payments.length} payment(s) pending over 2 hours` });
  // Silence is the failure mode nobody reports: a hub that stops recording
  // looks exactly like a hub with nothing to record.
  if (flow && flow.registered7d === 0 && (totals.last24h ?? 0) === 0) {
    alerts.push({ level: 'warn', text: 'No batches registered anywhere in the last 7 days' });
  }

  return {
    generatedAt: new Date().toISOString(),
    config: {
      chainId: env.CHAIN_ID,
      registry: env.BATCH_REGISTRY_ADDRESS,
      roleManager: env.ROLE_MANAGER_ADDRESS,
      forwarder: env.FORWARDER_ADDRESS,
    },
    dbError, chainError, alerts, chain, totals, batches: diagnosed, roles, payments,
    flow, recent, activity, operators, hubs,
  };
}

app.get('/api/report', async (req, res) => {
  try {
    if (req.query.fresh || Date.now() - cache.at > TTL_MS) {
      // Share one build between overlapping callers. The cache alone did not
      // stop two tabs from each starting a full report, which is the pile of
      // serial RPC calls it was added to avoid.
      inFlight ??= buildReport()
        .then((data) => {
          cache = { at: Date.now(), data };
          return data;
        })
        .finally(() => {
          inFlight = null;
        });
      await inFlight;
    }
    res.json(cache.data);
  } catch (err) {
    // One line, not a stack: this endpoint is polled, and a repeating stack
    // buries the line that says what is actually wrong.
    console.error(`report failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Loopback only. This process holds a production database URL, so it should
// not be reachable from anything but this machine.
const server = app.listen(env.PORT, '127.0.0.1', () => {
  console.log(`CAFS devtools  →  http://127.0.0.1:${env.PORT}`);
  console.log(`chain ${env.CHAIN_ID}, registry ${env.BATCH_REGISTRY_ADDRESS}  (read only)`);
  console.log(`database    ${dbSummary ?? 'NOT USABLE: ' + dbUrlError}`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${env.PORT} is already in use — the dashboard is probably already running.`);
    console.error(`Open http://127.0.0.1:${env.PORT}, or set PORT in .env.devtools to use another.`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => close().finally(() => process.exit(0))));
}
