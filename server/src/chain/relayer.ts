import type { TypedDataField } from 'ethers';
import { env } from '../env.js';
import { logger } from '../lib/logger.js';
import { FORWARD_REQUEST_TYPES } from './abi.js';
import { batchRegistry, chainEnabled, forwarder, roleManager } from './client.js';
import { deriveSigner } from './derivation.js';

/**
 * Gas sponsorship via ERC-2771: the operator's derived wallet signs a
 * ForwardRequest (no gas, no seed phrase held by the user) and the master/
 * relayer wallet submits it, paying the fee. On-chain, `_msgSender()` resolves
 * to the operator's EOA — so the operator wallet is the recorded signer.
 */

export type RelayResult = { txHash: string | null; status: 'CONFIRMED' | 'FAILED' | 'SKIPPED' };

const SKIPPED: RelayResult = { txHash: null, status: 'SKIPPED' };

/** Grant an operator wallet the roles it needs for the full batch lifecycle. */
export async function grantOperatorRoles(address: string): Promise<string[]> {
  if (!chainEnabled()) return [];
  const rm = roleManager();
  const roles: string[] = [
    await rm.FIELD_OFFICER_ROLE(),
    await rm.DRYER_OPERATOR_ROLE(),
    await rm.LOGISTICS_ROLE(),
  ];
  const hashes: string[] = [];
  for (const role of roles) {
    if (await rm.hasRole(role, address)) continue;
    const tx = await rm.grantRole(role, address);
    await tx.wait();
    hashes.push(tx.hash);
  }
  return hashes;
}

async function relay(
  index: number,
  data: string,
  context: Record<string, unknown>
): Promise<RelayResult> {
  if (!chainEnabled() || !env.FORWARDER_ADDRESS) return SKIPPED;
  try {
    const signer = deriveSigner(index); // re-derive operator key to sign, then discard
    const fwd = forwarder();
    const from = signer.address;
    const to = env.BATCH_REGISTRY_ADDRESS as string;
    const nonce: bigint = await fwd.nonces(from);
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const gas = 600_000n;

    const domain = {
      name: 'DryChainForwarder',
      version: '1',
      chainId: env.CHAIN_ID,
      verifyingContract: env.FORWARDER_ADDRESS,
    };

    const message = { from, to, value: 0n, gas, nonce, deadline, data };
    const signature = await signer.signTypedData(
      domain,
      FORWARD_REQUEST_TYPES as unknown as Record<string, TypedDataField[]>,
      message
    );

    // execute() struct omits nonce (read internally); signature covers it.
    const requestData = { from, to, value: 0n, gas, deadline, data, signature };
    const tx = await fwd.execute(requestData);
    const receipt = await tx.wait();
    return { txHash: tx.hash, status: receipt?.status === 1 ? 'CONFIRMED' : 'FAILED' };
  } catch (err) {
    const reason = (err as { shortMessage?: string }).shortMessage ?? (err as Error).message;
    // Without the batch and step, a refusal that survives a retry leaves no
    // trace of which write failed or why.
    logger.warn({ ...context, reason }, 'meta-tx relay refused');
    return { txHash: null, status: 'FAILED' };
  }
}

// On-chain BatchState: 0 Registered, 1 DryingStarted, 2 DryingCompleted, 3 Delivered.
// Enum members are stored by position, so this must match BatchRegistry.sol
// exactly — a mismatch writes the wrong stage without erroring.

/** The forwarder nonce an operator's next meta-transaction must be signed with. */
export async function forwarderNonce(index: number): Promise<bigint> {
  const signer = deriveSigner(index);
  return forwarder().nonces(signer.address) as Promise<bigint>;
}

/**
 * Wait until the forwarder reports a nonce past `previous`, for up to ~15s.
 * Relaying back to back without this signs the second request against a stale
 * nonce, which the forwarder refuses.
 */
export async function awaitNonceAdvance(index: number, previous: bigint): Promise<boolean> {
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if ((await forwarderNonce(index)) > previous) return true;
  }
  return false;
}

/** The batch's state according to the registry itself, or null if unregistered. */
export async function chainStateOf(batchId: string): Promise<number | null> {
  if (!chainEnabled()) return null;
  const registry = batchRegistry();
  // Both reads are left to throw. Swallowing the state read would return null,
  // which the caller reads as "not registered", and it would then try to
  // register a batch that already exists.
  const [exists, state] = await Promise.all([
    registry.isBatchExists(batchId) as Promise<boolean>,
    registry.getBatchState(batchId) as Promise<bigint>,
  ]);
  return exists ? Number(state) : null;
}

/**
 * Weights are written to the registry in GRAMS.
 *
 * The field is a uint256 with no fractional part. Kilograms were used at first,
 * which silently destroyed anything under half a kilo: a 1.1 kg batch drying to
 * 0.1 kg rounded to 0, and the registry rejects a zero weight. Grams give three
 * more decimal places than anyone weighs to.
 */
export const GRAMS_PER_KG = 1000;
export const toGrams = (kg: number): bigint => BigInt(Math.round(kg * GRAMS_PER_KG));

/**
 * Which unit a batch already on chain was written in.
 *
 * Batches registered before the switch hold kilograms, and the registry refuses
 * any later weight above the one it stored. Sending grams for those would read
 * as a thousand-fold increase and be rejected, so each batch keeps the unit it
 * was registered with. New batches are always grams.
 */
export async function weightScaleFor(
  batchId: string,
  dbFreshWeightKg: number
): Promise<number | null> {
  try {
    const b = (await batchRegistry().getBatch(batchId)) as { freshWeight: bigint };
    const stored = Number(b.freshWeight);
    if (stored === Math.round(dbFreshWeightKg * GRAMS_PER_KG)) return GRAMS_PER_KG;
    if (stored === Math.round(dbFreshWeightKg)) return 1;
    // Neither matches: trust the magnitude rather than guess wrong.
    return stored > dbFreshWeightKg * 10 ? GRAMS_PER_KG : 1;
  } catch (err) {
    // null, never a default. Every batch already on chain holds kilograms, so
    // defaulting to grams would send a thousand-fold weight, the registry
    // would reject it as an increase, and three attempts would be spent
    // marking a healthy batch failed. Not writing is the safe outcome.
    logger.warn({ batchId, err }, 'Could not read the stored weight; skipping this relay');
    return null;
  }
}

export function relayRegister(
  index: number,
  batchId: string,
  facilityId: string,
  freshWeight: number,
  metadataHash: string
): Promise<RelayResult> {
  const data = batchRegistry().interface.encodeFunctionData('registerBatch', [
    batchId,
    facilityId,
    toGrams(freshWeight),
    metadataHash,
  ]);
  return relay(index, data, { batchId, step: 'registerBatch' });
}

export function relayDrying(
  index: number,
  batchId: string,
  facilityId: string,
  state: 1 | 2,
  currentWeight: number,
  metadataHash: string,
  /** 1000 for a batch registered in grams, 1 for a legacy kilogram one. */
  scale: number = GRAMS_PER_KG
): Promise<RelayResult> {
  const weight = BigInt(Math.round(currentWeight * scale));
  if (weight === 0n) {
    // Only reachable for a batch registered in kilograms before the switch to
    // grams. The registry refuses a zero weight and no retry changes that, so
    // this fails without being sent: three attempts and their waits would buy
    // nothing but delay on the operator's request.
    logger.warn(
      { batchId, currentWeight, unit: scale === GRAMS_PER_KG ? 'g' : 'kg' },
      'Weight rounds to zero in the unit this batch was registered with; the registry will refuse it'
    );
    return Promise.resolve({ txHash: null, status: 'FAILED' as const });
  }
  const data = batchRegistry().interface.encodeFunctionData('updateDryingSession', [
    batchId,
    facilityId,
    state,
    weight,
    metadataHash,
  ]);
  return relay(index, data, {
    batchId,
    step: 'updateDryingSession',
    state,
    weight: weight.toString(),
    unit: scale === GRAMS_PER_KG ? 'g' : 'kg',
  });
}

export function relayLogistics(
  index: number,
  batchId: string,
  facilityId: string,
  state: 3,
  metadataHash: string
): Promise<RelayResult> {
  const data = batchRegistry().interface.encodeFunctionData('updateLogistics', [
    batchId,
    facilityId,
    state,
    metadataHash,
  ]);
  return relay(index, data, { batchId, step: 'updateLogistics', state });
}

export async function verifyOnChain(batchId: string, metadataHash: string): Promise<boolean> {
  if (!chainEnabled()) return false;
  try {
    return await batchRegistry().verifyMetadata(batchId, metadataHash);
  } catch {
    return false;
  }
}
