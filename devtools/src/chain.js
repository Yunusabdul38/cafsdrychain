import { Contract, Interface, JsonRpcProvider, formatEther } from 'ethers';
import { env } from './env.js';

const REGISTRY_ABI = [
  'function registerBatch(string batchId, string facilityId, uint256 freshWeight, string metadataHash)',
  'function updateDryingSession(string batchId, string facilityId, uint8 newState, uint256 currentWeight, string metadataHash)',
  'function updateLogistics(string batchId, string facilityId, uint8 newState, string metadataHash)',
  'function isBatchExists(string batchId) view returns (bool)',
  'function getBatchState(string batchId) view returns (uint8)',
  'function getBatch(string batchId) view returns (tuple(string batchId,address creator,uint256 createdAt,uint256 updatedAt,string metadataHash,uint8 state,string currentFacilityId,uint256 freshWeight,uint256 currentWeight))',
  'function verifyMetadata(string batchId, string metadataHash) view returns (bool)',
  'function paused() view returns (bool)',
  'function isTrustedForwarder(address) view returns (bool)',
];

const ROLE_ABI = [
  'function FIELD_OFFICER_ROLE() view returns (bytes32)',
  'function DRYER_OPERATOR_ROLE() view returns (bytes32)',
  'function LOGISTICS_ROLE() view returns (bytes32)',
  'function hasRole(bytes32 role, address account) view returns (bool)',
];

/** Custom errors carry no text; without these a revert reads "unknown custom error". */
const ERRORS = new Interface([
  'error Unauthorized()',
  'error BatchExists()',
  'error BatchMissing()',
  'error InvalidState()',
  'error InvalidTransition(uint8 from, uint8 to)',
  'error EmptyBatchId()',
  'error EmptyMetadata()',
  'error InvalidWeight()',
  'error WeightIncreased(uint256 freshWeight, uint256 currentWeight)',
  'error ZeroAddress()',
  'error EnforcedPause()',
]);

export const provider = new JsonRpcProvider(env.RPC_URL, env.CHAIN_ID, { staticNetwork: true });
export const registry = new Contract(env.BATCH_REGISTRY_ADDRESS, REGISTRY_ABI, provider);
export const roleManager = new Contract(env.ROLE_MANAGER_ADDRESS, ROLE_ABI, provider);

/** The step index each database stage expects the registry to have reached. */
const TARGET = {
  REGISTERED: 0, AWAITING_PAYMENT: 0, DRYING: 1, DRIED: 2, DELIVERED: 3,
};
/** The registry stores weights as whole grams. */
const GRAMS_PER_KG = 1000;
const STATE_NAME = ['Registered', 'DryingStarted', 'DryingCompleted', 'Delivered'];

function explainRevert(err) {
  const d = err?.data ?? err?.info?.error?.data;
  if (typeof d === 'string' && d.startsWith('0x')) {
    if (d.startsWith('0x4e487b71')) return `Panic(0x${BigInt('0x' + d.slice(10)).toString(16)})`;
    if (d === '0x') return 'reverted with no reason (often an invalid enum value)';
    try {
      const p = ERRORS.parseError(d);
      if (p) return p.args.length ? `${p.name}(${p.args.map(String).join(', ')})` : `${p.name}()`;
    } catch { /* fall through */ }
    return `unrecognised revert ${d.slice(0, 10)}`;
  }
  return err?.shortMessage ?? err?.message ?? 'unknown';
}

export async function chainHealth() {
  const out = {};
  try {
    const id = Number(await provider.send('eth_chainId', []));
    out.rpc = { ok: id === env.CHAIN_ID, chainId: id, expected: env.CHAIN_ID };
    out.block = await provider.getBlockNumber();
  } catch (err) {
    out.rpc = { ok: false, error: err.shortMessage ?? err.message };
    return out;
  }
  out.paused = await registry.paused().then((v) => ({ ok: !v, value: v })).catch(() => null);
  out.trustsForwarder = env.FORWARDER_ADDRESS
    ? await registry.isTrustedForwarder(env.FORWARDER_ADDRESS)
        .then((v) => ({ ok: v, value: v })).catch(() => null)
    : null;
  if (env.RELAYER_ADDRESS) {
    // Guarded like the reads above it: one rate-limited call here used to take
    // the whole chain panel down with it.
    try {
      const eth = Number(formatEther(await provider.getBalance(env.RELAYER_ADDRESS)));
      out.relayer = { address: env.RELAYER_ADDRESS, eth, ok: eth >= env.RELAYER_LOW_BALANCE };
      const [latest, pending] = await Promise.all([
        provider.getTransactionCount(env.RELAYER_ADDRESS, 'latest'),
        provider.getTransactionCount(env.RELAYER_ADDRESS, 'pending'),
      ]);
      out.relayer.stuck = pending - latest;
    } catch {
      out.relayer = null;
    }
  }
  return out;
}

/** Which roles each operator wallet actually holds on the configured RoleManager. */
export async function roleReport(wallets) {
  const ids = {
    FIELD_OFFICER: await roleManager.FIELD_OFFICER_ROLE(),
    DRYER_OPERATOR: await roleManager.DRYER_OPERATOR_ROLE(),
    LOGISTICS: await roleManager.LOGISTICS_ROLE(),
  };
  const rows = [];
  for (const w of wallets) {
    const held = {};
    for (const [name, id] of Object.entries(ids)) {
      held[name] = await roleManager.hasRole(id, w.address).catch(() => null);
    }
    const values = Object.values(held);
    rows.push({
      ...w,
      roles: held,
      // null is "the node did not answer", which is not the same as "the role
      // is not granted". Treating it as missing turned a rate-limited RPC into
      // a critical alert saying operators had lost their permissions.
      unknown: values.some((v) => v === null),
      ok: !values.some((v) => v === false),
    });
  }
  return rows;
}

/**
 * For one batch that is behind: what the registry thinks, what the next write
 * would be, and what that write actually fails with.
 *
 * Simulated straight at the registry rather than through the forwarder, which
 * discards the target's revert reason. Outside the forwarder _msgSender()
 * falls back to msg.sender, so the same role and state checks still run.
 */
export async function diagnoseBatch(b) {
  const target = TARGET[b.stage] ?? 0;
  // Left to throw: a swallowed failure here reads as "not registered", and the
  // simulation would then report BatchExists for a batch that is registered.
  const exists = await registry.isBatchExists(b.batchId);
  const current = exists ? Number(await registry.getBatchState(b.batchId)) : -1;
  const out = {
    batchId: b.batchId, product: b.product, stage: b.stage, location: b.location,
    operator: b.operator, wallet: b.wallet, createdAt: b.createdAt,
    chainState: current, chainStateName: current >= 0 ? STATE_NAME[current] : 'not registered',
    target, targetName: STATE_NAME[target], behindBy: Math.max(0, target - current),
  };
  if (!b.wallet) { out.reason = 'operator has no wallet, so nothing can be signed'; return out; }
  if (current >= target) { out.reason = 'already level with the database'; out.ok = true; return out; }

  const hash = b.metadataHash;

  // Mirror the server exactly: grams for anything new, and whatever unit a
  // batch already on chain was registered with. Simulating in the wrong unit
  // would report a revert reason the server never actually hits.
  let scale = GRAMS_PER_KG;
  if (current >= 0) {
    try {
      const onChain = await registry.getBatch(b.batchId);
      const stored = Number(onChain.freshWeight);
      scale = stored === Math.round(b.freshWeight * GRAMS_PER_KG) ? GRAMS_PER_KG
            : stored === Math.round(b.freshWeight) ? 1
            : stored > b.freshWeight * 10 ? GRAMS_PER_KG : 1;
    } catch { /* keep grams */ }
  }
  const scaled = (kg) => BigInt(Math.round(kg * scale));
  const fresh = scaled(b.freshWeight);
  const data =
    current === -1 ? registry.interface.encodeFunctionData('registerBatch', [b.batchId, b.location, fresh, hash])
    : current === 0 ? registry.interface.encodeFunctionData('updateDryingSession', [b.batchId, b.location, 1, fresh, hash])
    : current === 1 ? registry.interface.encodeFunctionData('updateDryingSession', [b.batchId, b.location, 2, scaled(b.finalWeight ?? b.freshWeight), hash])
    : registry.interface.encodeFunctionData('updateLogistics', [b.batchId, b.location, 3, hash]);
  out.nextStep = current === -1 ? 'registerBatch' : current === 2 ? 'updateLogistics' : 'updateDryingSession';

  // The registry stores whole kilograms, so the server rounds before sending.
  // A sub-kilogram weight rounds to 0 and the registry rejects it, which is
  // invisible unless the rounded value is shown next to the original.
  if (out.nextStep !== 'updateLogistics') {
    const raw = current === 1 ? (b.finalWeight ?? b.freshWeight) : b.freshWeight;
    out.weight = {
      raw,
      sent: Math.round(raw * scale),
      unit: scale === GRAMS_PER_KG ? 'g' : 'kg',
      fresh: b.freshWeight,
      final: b.finalWeight,
    };
  }

  try {
    await provider.call({ to: env.BATCH_REGISTRY_ADDRESS, data, from: b.wallet });
    out.ok = true;
    out.reason = 'the write succeeds when simulated, so the failure is transient';
  } catch (err) {
    out.ok = false;
    out.reason = explainRevert(err);
  }
  return out;
}
