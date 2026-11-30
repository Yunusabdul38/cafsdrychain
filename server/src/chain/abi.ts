// Minimal ABIs for the deployed contracts (see /contracts).

export const ROLE_MANAGER_ABI = [
  'function FIELD_OFFICER_ROLE() view returns (bytes32)',
  'function DRYER_OPERATOR_ROLE() view returns (bytes32)',
  'function LOGISTICS_ROLE() view returns (bytes32)',
  'function hasRole(bytes32 role, address account) view returns (bool)',
  'function grantRole(bytes32 role, address account)',
] as const;

export const BATCH_REGISTRY_ABI = [
  'function registerBatch(string batchId, string facilityId, uint256 freshWeight, string metadataHash)',
  'function updateDryingSession(string batchId, string facilityId, uint8 newState, uint256 currentWeight, string metadataHash)',
  'function updateLogistics(string batchId, string facilityId, uint8 newState, string metadataHash)',
  'function isBatchExists(string batchId) view returns (bool)',
  'function verifyMetadata(string batchId, string metadataHash) view returns (bool)',
  'function getBatchState(string batchId) view returns (uint8)',
  'function getBatch(string batchId) view returns (tuple(string batchId,address creator,uint256 createdAt,uint256 updatedAt,string metadataHash,uint8 state,string currentFacilityId,uint256 freshWeight,uint256 currentWeight))',
  // Custom errors carry no text, so ethers reports "unknown custom error"
  // unless the interface can match the 4-byte selector.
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
] as const;

// OpenZeppelin v5 ERC2771Forwarder
export const FORWARDER_ABI = [
  'function nonces(address owner) view returns (uint256)',
  'function execute((address from,address to,uint256 value,uint256 gas,uint48 deadline,bytes data,bytes signature) request) payable',
  'function verify((address from,address to,uint256 value,uint256 gas,uint48 deadline,bytes data,bytes signature) request) view returns (bool)',
  // The forwarder's own refusals. FailedInnerCall means the registry reverted
  // and the forwarder discarded its reason — diagnoseChain.ts recovers it.
  'error ERC2771ForwarderInvalidSigner(address signer, address from)',
  'error ERC2771ForwarderExpiredRequest(uint48 deadline)',
  'error ERC2771UntrustfulTarget(address target, address forwarder)',
  'error ERC2771ForwarderMismatchedValue(uint256 requestedValue, uint256 msgValue)',
  'error FailedInnerCall()',
] as const;

// EIP-712 types for the OZ v5 ForwardRequest (nonce is part of the signed struct).
export const FORWARD_REQUEST_TYPES = {
  ForwardRequest: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'gas', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint48' },
    { name: 'data', type: 'bytes' },
  ],
} as const;
