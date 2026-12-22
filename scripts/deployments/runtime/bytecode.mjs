import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { CONTRACTS_ROOT } from './paths.mjs';
import { call, cast, sameAddress } from './chain.mjs';
import { readJson } from './fsx.mjs';

/**
 * Compares the runtime code deployed on chain with a local `forge build`.
 *
 * Immutable variables are written into the runtime code at deployment, so the
 * local artifact (zeros in those slots) never hashes equal to the on-chain code.
 * Both sides are masked with the artifact's `immutableReferences` before
 * comparison. Reproducibility also depends on `bytecode_hash = "none"` and
 * `cbor_metadata = false` in foundry.toml.
 */

const artifactsRoot = path.join(CONTRACTS_ROOT, 'out');

/** Maps Solidity contract names to artifact files. */
export async function buildArtifactIndex() {
  const index = new Map();
  for (const entry of await readdir(artifactsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.sol')) continue;
    for (const file of await readdir(path.join(artifactsRoot, entry.name))) {
      if (file.endsWith('.json')) index.set(file.replace(/\.json$/, ''), path.join(artifactsRoot, entry.name, file));
    }
  }
  if (index.size === 0) throw new Error('No Foundry artifacts found; run `forge build` in packages/contracts first');
  return index;
}

/** Ledger keys are camelCase; Solidity artifacts are PascalCase file names. */
export function candidateContractNames(ledgerKey) {
  const pascal = ledgerKey.charAt(0).toUpperCase() + ledgerKey.slice(1);
  return [`Antseed${pascal}`, pascal, ledgerKey];
}

export async function findArtifact(index, ledgerKey) {
  for (const name of candidateContractNames(ledgerKey)) {
    const file = index.get(name);
    if (!file) continue;
    const artifact = await readJson(file);
    const object = artifact.deployedBytecode?.object;
    if (object && object !== '0x') return { name, artifact };
  }
  return null;
}

function maskImmutables(hex, immutableReferences) {
  const bytes = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  for (const references of Object.values(immutableReferences ?? {})) {
    for (const { start, length } of references) bytes.fill(0, start, start + length);
  }
  return bytes;
}

/**
 * Returns null when the on-chain code matches the artifact, otherwise a
 * human-readable reason.
 */
export function compareRuntimeCode(rpcUrl, address, artifact) {
  const onChain = cast(rpcUrl, ['code', address]);
  if (onChain === '0x') return `no code at ${address}`;
  const local = maskImmutables(artifact.deployedBytecode.object, artifact.deployedBytecode.immutableReferences);
  const deployed = maskImmutables(onChain, artifact.deployedBytecode.immutableReferences);
  if (local.length !== deployed.length) return `runtime code length ${deployed.length} != local ${local.length}`;
  if (!local.equals(deployed)) return 'runtime code differs from the local build (immutables masked)';
  return null;
}

/**
 * Returns null when the on-chain code hash equals the one recorded at deployment, otherwise a
 * human-readable reason. For contracts the local build no longer describes.
 */
export function compareRecordedCodeHash(rpcUrl, address, runtimeCodeHash) {
  if (!runtimeCodeHash) return 'no recorded runtime code hash';
  const onChain = cast(rpcUrl, ['codehash', address]);
  if (onChain.toLowerCase() !== runtimeCodeHash.toLowerCase()) {
    return `on-chain code hash ${onChain} != recorded ${runtimeCodeHash}`;
  }
  return null;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * Checks a deployed contract against its local artifact, its owner with no pending transfer (skipped
 * when `owner` is null, for a contract whose ownership may have moved on), and the `wiring` reads
 * (`signature` -> expected address). Errors start with the migration `id`.
 */
export async function checkDeployed({ id, rpcUrl, artifacts, key, address, owner, wiring = {} }) {
  const found = await findArtifact(artifacts, key);
  if (!found) throw new Error(`${id} missing ${key} artifact; run forge build`);
  const mismatch = compareRuntimeCode(rpcUrl, address, found.artifact);
  if (mismatch) throw new Error(`${id} ${key} ${mismatch}`);
  const ownership = owner === null ? {} : { 'owner()(address)': owner, 'pendingOwner()(address)': ZERO_ADDRESS };
  const reads = { ...ownership, ...wiring };
  for (const [signature, expected] of Object.entries(reads)) {
    if (!sameAddress(call(rpcUrl, address, signature), expected)) throw new Error(`${id} ${key} wiring or ownership mismatch`);
  }
}
