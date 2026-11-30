/**
 * Why is this batch not on the chain?
 *
 * Usage:  pnpm tsx src/scripts/diagnoseChain.ts DRY-2K7F-9X1
 *
 * Read-only: it sends nothing and spends nothing. It walks the same path a
 * relay takes, then simulates the exact write that is failing so the
 * registry's own revert reason is printed rather than discarded.
 */
import { Contract, Interface, formatEther } from 'ethers';
import type { TypedDataField } from 'ethers';
import { env } from '../env.js';
import { prisma } from '../lib/prisma.js';
import {
  batchRegistry,
  chainEnabled,
  forwarder,
  provider,
  relayer,
  roleManager,
} from '../chain/client.js';
import { deriveSigner } from '../chain/derivation.js';
import { weightScaleFor, GRAMS_PER_KG } from '../chain/relayer.js';
import { FORWARD_REQUEST_TYPES } from '../chain/abi.js';

/** Not in the app's ABIs, because the app never needs to call them. */
const EXTRA_ABI = [
  'function paused() view returns (bool)',
  'function isTrustedForwarder(address) view returns (bool)',
];

/** Custom errors are returned as 4-byte selectors; without these they print as hex. */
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
  'error ERC2771ForwarderInvalidSigner(address signer, address from)',
  'error ERC2771ForwarderExpiredRequest(uint48 deadline)',
  'error ERC2771UntrustfulTarget(address target, address forwarder)',
  'error ERC2771ForwarderMismatchedValue(uint256 requestedValue, uint256 msgValue)',
  // What the forwarder reverts with when the registry refuses: without it the
  // simulation prints raw hex for the very case this script exists to explain.
  'error FailedInnerCall()',
]);

const STAGE_TARGET: Record<string, number> = {
  REGISTERED: 0,
  AWAITING_PAYMENT: 0,
  DRYING: 1,
  DRIED: 2,
  DELIVERED: 3,
};

let failures = 0;
const ok = (s: string) => console.log(`  ok    ${s}`);
const bad = (s: string) => {
  failures++;
  console.log(`  FAIL  ${s}`);
};
const note = (s: string) => console.log(`        ${s}`);
const head = (s: string) => console.log(`\n${s}`);

/** Pull the revert payload out of wherever ethers happened to put it. */
function revertData(err: unknown): string | null {
  const e = err as { data?: unknown; info?: { error?: { data?: unknown } } };
  const raw = e?.data ?? e?.info?.error?.data;
  return typeof raw === 'string' && raw.startsWith('0x') && raw.length >= 10 ? raw : null;
}

function explain(err: unknown): string {
  const data = revertData(err);
  if (data) {
    try {
      const parsed = ERRORS.parseError(data);
      if (parsed) {
        const args = parsed.args.length ? `(${parsed.args.map(String).join(', ')})` : '';
        return `${parsed.name}${args}`;
      }
    } catch {
      /* fall through to the message */
    }
    return `unrecognised revert ${data.slice(0, 10)}`;
  }
  return (err as { shortMessage?: string }).shortMessage ?? (err as Error).message;
}

async function main(): Promise<void> {
  const batchId = process.argv[2];
  if (!batchId) {
    console.error('Usage: pnpm tsx src/scripts/diagnoseChain.ts <BATCH-ID>');
    process.exit(1);
  }

  head('1. Configuration');
  if (!chainEnabled()) {
    bad('CHAIN_ENABLED is off, or an address or key is missing — nothing is written to the chain at all');
    return;
  }
  ok('chain integration is on');
  note(`registry  ${env.BATCH_REGISTRY_ADDRESS}`);
  note(`forwarder ${env.FORWARDER_ADDRESS}`);
  note(`roles     ${env.ROLE_MANAGER_ADDRESS}`);

  head('2. RPC');
  const reported = Number(await provider().send('eth_chainId', []));
  if (reported !== env.CHAIN_ID) {
    bad(`RPC is chain ${reported} but CHAIN_ID is ${env.CHAIN_ID} — every signature is bound to the chain id, so every write is refused`);
  } else {
    ok(`reachable, chain ${reported}`);
  }

  head('3. Relayer wallet (pays the gas)');
  const relayerAddress = relayer().address;
  note(`address ${relayerAddress}`);
  const balance = await provider().getBalance(relayerAddress);
  const eth = Number(formatEther(balance));
  if (eth < env.RELAYER_LOW_BALANCE) {
    bad(`balance ${eth} ETH is below RELAYER_LOW_BALANCE (${env.RELAYER_LOW_BALANCE}) — fund this address`);
  } else {
    ok(`balance ${eth} ETH`);
  }
  const [latest, pending] = await Promise.all([
    provider().getTransactionCount(relayerAddress, 'latest'),
    provider().getTransactionCount(relayerAddress, 'pending'),
  ]);
  if (pending > latest) {
    bad(`${pending - latest} transaction(s) stuck pending — every later write queues behind them and times out`);
  } else {
    ok(`nonce ${latest}, nothing stuck`);
  }

  head('4. Registry contract');
  const extra = new Contract(env.BATCH_REGISTRY_ADDRESS as string, EXTRA_ABI, provider());
  try {
    (await extra.paused()) ? bad('the registry is PAUSED — all writes revert until it is unpaused') : ok('not paused');
  } catch {
    note('paused() not callable — skipped');
  }
  try {
    (await extra.isTrustedForwarder(env.FORWARDER_ADDRESS))
      ? ok('registry trusts the configured forwarder')
      : bad('the registry does NOT trust FORWARDER_ADDRESS — every meta-transaction reverts. Addresses are out of step with the deployment');
  } catch {
    note('isTrustedForwarder() not callable — skipped');
  }

  head('5. Batch record');
  const batch = await prisma.batch.findUnique({
    where: { batchId },
    include: { operator: { include: { wallet: true } } },
  });
  if (!batch) {
    bad(`no batch ${batchId} in the database`);
    return;
  }
  ok(`${batch.product} at ${batch.location}, stage ${batch.stage}`);
  note(`fresh ${batch.freshWeight} kg, final ${batch.finalWeight ?? 'not set'} kg`);
  note(`chainStatus ${batch.chainStatus}, operator ${batch.operator.email}`);
  if (!batch.metadataHash) bad('batch has no metadata hash to anchor');

  const index = batch.operator.wallet?.index;
  if (index === undefined) {
    bad('this batch\'s operator has no wallet, so nothing can be signed for it');
    return;
  }
  const signer = deriveSigner(index);
  note(`operator wallet ${signer.address} (index ${index})`);
  if (batch.operator.wallet && batch.operator.wallet.address !== signer.address) {
    bad(`stored wallet ${batch.operator.wallet.address} does not match the key derived from the current seed — WALLET_MASTER seed has changed`);
  }

  head('6. Operator roles on this deployment');
  const rm = roleManager();
  for (const name of ['FIELD_OFFICER_ROLE', 'DRYER_OPERATOR_ROLE', 'LOGISTICS_ROLE'] as const) {
    const role = await rm[name]();
    (await rm.hasRole(role, signer.address))
      ? ok(name)
      : bad(`${name} is NOT granted to this operator — the matching write reverts with Unauthorized()`);
  }

  head('7. Chain state');
  const registry = batchRegistry();
  const exists = (await registry.isBatchExists(batchId)) as boolean;
  const target = STAGE_TARGET[batch.stage] ?? 0;
  const current = exists ? Number(await registry.getBatchState(batchId)) : -1;
  note(`registry says ${exists ? `state ${current}` : 'not registered'}, database wants state ${target}`);
  if (current >= target) {
    ok('the chain is already level with the database — nothing to replay');
    return;
  }
  note(`${target - current} step(s) behind`);

  head('8. Simulating the next write');
  const hash = batch.metadataHash;
  // Must match the relayer: grams for a batch reaching the chain for the first
  // time, and whatever unit an existing one was registered with. Simulating in
  // the wrong unit reports a revert the relayer never actually hits.
  const scale = current < 0 ? GRAMS_PER_KG : await weightScaleFor(batchId, batch.freshWeight);
  if (scale === null) {
    bad('could not read the stored weight, so the unit this batch uses is unknown');
    return;
  }
  const scaled = (kg: number) => BigInt(Math.round(kg * scale));
  note(`weights sent in ${scale === GRAMS_PER_KG ? 'grams' : 'kilograms'}`);
  const data =
    current === -1
      ? registry.interface.encodeFunctionData('registerBatch', [
          batchId, batch.location, scaled(batch.freshWeight), hash,
        ])
      : current === 0
        ? registry.interface.encodeFunctionData('updateDryingSession', [
            batchId, batch.location, 1, scaled(batch.freshWeight), hash,
          ])
        : current === 1
          ? registry.interface.encodeFunctionData('updateDryingSession', [
              batchId, batch.location, 2,
              scaled(batch.finalWeight ?? batch.freshWeight), hash,
            ])
          : registry.interface.encodeFunctionData('updateLogistics', [
              batchId, batch.location, 3, hash,
            ]);
  const step = current === -1 ? 'registerBatch' : current === 2 ? 'updateLogistics' : 'updateDryingSession';
  note(`next step is ${step}`);

  const fwd = forwarder();
  const request = {
    from: signer.address,
    to: env.BATCH_REGISTRY_ADDRESS as string,
    value: 0n,
    gas: 600_000n,
    deadline: Math.floor(Date.now() / 1000) + 3600,
    data,
  };
  const signature = await signer.signTypedData(
    { name: 'DryChainForwarder', version: '1', chainId: env.CHAIN_ID, verifyingContract: env.FORWARDER_ADDRESS },
    FORWARD_REQUEST_TYPES as unknown as Record<string, TypedDataField[]>,
    { ...request, nonce: await fwd.nonces(signer.address) }
  );
  const signed = { ...request, signature };

  (await fwd.verify(signed))
    ? ok('the forwarder accepts the signature')
    : bad('the forwarder rejects the signature — wrong chain id, forwarder address, deadline or nonce');

  let forwarderOk = false;
  try {
    await fwd.execute.staticCall(signed);
    forwarderOk = true;
    ok('the write SUCCEEDS when simulated — the failure is transient (RPC or timing), so the sweeper should clear it');
  } catch (err) {
    bad(`through the forwarder, the write reverts: ${explain(err)}`);
  }

  if (!forwarderOk) {
    // OpenZeppelin's forwarder discards the target's revert data: execute()
    // reverts with FailedInnerCall() instead of bubbling up what the registry
    // said, so the reason never reaches the log. Calling the registry directly
    // as the operator runs the same role and state checks and does surface it,
    // because _msgSender() falls back to msg.sender outside the forwarder.
    head('9. Asking the registry directly, as the operator');
    try {
      await provider().call({ to: env.BATCH_REGISTRY_ADDRESS as string, data, from: signer.address });
      ok('the registry accepts this call — so the refusal is in the forwarder, not the registry');
    } catch (err) {
      bad(`the registry refuses it: ${explain(err)}`);
    }
  }
}

main()
  .catch((err) => {
    console.error(`\nDiagnosis could not finish: ${(err as Error).message}`);
    failures++;
  })
  .finally(async () => {
    await prisma.$disconnect();
    console.log(failures === 0 ? '\nNo problems found.' : `\n${failures} problem(s) found above.`);
    process.exit(failures === 0 ? 0 : 1);
  });
