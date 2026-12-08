import { keccak256, encodePacked, stringToBytes, zeroAddress } from "viem";
import type { EvmOnEventContext, Entity } from "envio";

export type handlerContext = EvmOnEventContext;
export type Domain = Entity<"Subgraph_domain">;

// Domain with effectiveOwner_id derived by setDomain rather than by each caller
export type DomainInput = Omit<
  Domain,
  "effectiveOwner_id" | "registrationExpiryDate" | "namespace"
> & {
  effectiveOwner_id?: string;
  registrationExpiryDate?: bigint | undefined;
  namespace?: string | undefined;
};

/**
 * Single write path for subgraph_domain. Derives effectiveOwner_id (the
 * wrapped owner when the name is wrapped, otherwise the registry owner) so no
 * handler can forget to keep it in sync with owner_id / wrappedOwner_id.
 */
export function setDomain(context: handlerContext, domain: DomainInput): void {
  context.Subgraph_domain.set({
    ...domain,
    expiryDate: clampLegacyExpiry(domain.expiryDate),
    registrationExpiryDate: clampLegacyExpiry(domain.registrationExpiryDate),
    namespace: domain.namespace,
    effectiveOwner_id: domain.wrappedOwner_id ?? domain.owner_id,
  });
}

// Legacy expiry fields (subgraph_domain, subgraph_registration, subgraph_wrapped_domain)
// are clamped to 9999-12-31T23:59:59Z, as the ENS subgraph does (ens-subgraph 16846b1,
// src/utils.ts MAX_LEGACY_EXPIRY). ENSv2 uses 2^64 - 1 for "never expires" (the
// Graveyard re-registers names with it), which consumers that turn expiryDate into a
// date cannot represent. Event rows and the v2 tables keep the raw value.
export const MAX_LEGACY_EXPIRY = 253402300799n;

export function clampLegacyExpiry<T extends bigint | undefined>(expiry: T): T {
  return (expiry !== undefined && expiry > MAX_LEGACY_EXPIRY ? MAX_LEGACY_EXPIRY : expiry) as T;
}

type RegistrationRow = Parameters<handlerContext["Subgraph_registration"]["set"]>[0];
type WrappedDomainRow = Parameters<handlerContext["Subgraph_wrapped_domain"]["set"]>[0];

/** Single write path for subgraph_registration (clamps expiryDate). */
export function setRegistration(context: handlerContext, row: RegistrationRow): void {
  context.Subgraph_registration.set({ ...row, expiryDate: clampLegacyExpiry(row.expiryDate) });
}

/** Single write path for subgraph_wrapped_domain (clamps expiryDate). */
export function setWrappedDomain(context: handlerContext, row: WrappedDomainRow): void {
  context.Subgraph_wrapped_domain.set({ ...row, expiryDate: clampLegacyExpiry(row.expiryDate) });
}

// Labels no event carries but every ENS consumer knows (keccak256 of the label text).
// Other such labels come from the label table (src/lib/labels.ts).
export const KNOWN_LABELS: Record<string, string> = {
  "0x4f5b812789fc606be1b3b16908db13fc7a9adf7ca72641f84d75b47069d3d7f0": "eth",
  "0xdec08c9dbbdd0890e300eb5062089b2d4b1c40e3673bbccb5423f7b37dcf9a9c": "reverse",
  "0xe5e14487b78f85faa6e1808e89246cf57dd34831548ff2e6097380d98db2504a": "addr",
};

// ─── Constants ──────────────────────────────────────────────────────────────

export const ROOT_NODE =
  "0x0000000000000000000000000000000000000000000000000000000000000000";

export const ETH_NODE =
  "0x93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae";

export const ADDR_REVERSE_NODE =
  "0x91d1777781884d03a6757a803996e38de2a42967fb37eeaca72729271025a9e2";

export const ZERO_ADDRESS = zeroAddress;

export const GRACE_PERIOD_SECONDS = 7776000n; // 90 days in seconds

// BASE_ETH_NODE = namehash("base.eth") = keccak256(ETH_NODE + keccak256("base"))
export const BASE_ETH_NODE =
  "0xff1e3c0eb00ec714e34b6114125fbde1dea2f24a72fbf672e7b7fd5690328e10";

// LINEA_ETH_NODE = namehash("linea.eth") = keccak256(ETH_NODE + keccak256("linea"))
export const LINEA_ETH_NODE =
  "0x527aac89ac1d1de5dd84cff89ec92c69b028ce9ce3fa3d654882474ab4402ec3";

// Set of all managed registrar nodes (for NameWrapper expiryDate preservation)
export const MANAGED_NODES = new Set([ETH_NODE, BASE_ETH_NODE, LINEA_ETH_NODE]);

// ThreeDNS hardcoded protocol-wide resolver (same on Optimism + Base)
export const THREEDNS_RESOLVER = "0xf97aac6c8dbaebcb54ff166d79706e3af7a813c8";

// ─── Namespaces ─────────────────────────────────────────────────────────────

export const NAMESPACE_3DNS = "3dns";

// Namespace comes from the registrar root a name sits under, not the chain
// it was indexed on: Base registers 3DNS names as well as base.eth names.
const NAMESPACE_BY_MANAGED_NODE: Record<string, string> = {
  [ETH_NODE]: "eth",
  [BASE_ETH_NODE]: "base",
  [LINEA_ETH_NODE]: "linea",
};

/**
 * Namespace for a newly created domain. Children of a managed registrar root
 * belong to that registrar; the root `eth` node is in "eth"; everything else
 * inherits from its parent (undefined if the parent has none).
 */
export function namespaceForNewDomain(
  node: string,
  parentNode: string | undefined,
  parentNamespace: string | undefined,
): string | undefined {
  if (node === ETH_NODE) return "eth";
  if (parentNode !== undefined && NAMESPACE_BY_MANAGED_NODE[parentNode]) {
    return NAMESPACE_BY_MANAGED_NODE[parentNode];
  }
  return parentNamespace;
}

// ─── Token / Label Helpers ──────────────────────────────────────────────────

/**
 * Convert a BaseRegistrar tokenId (bigint) to a labelHash hex string.
 * The tokenId IS the labelHash as a uint256.
 */
export function tokenIdToLabelHash(tokenId: bigint): string {
  return "0x" + tokenId.toString(16).padStart(64, "0");
}

// ─── Node Computation ───────────────────────────────────────────────────────

export function makeSubdomainNode(
  labelHash: string,
  parentNode: string,
): string {
  return keccak256(encodePacked(["bytes32", "bytes32"], [parentNode as `0x${string}`, labelHash as `0x${string}`]));
}

/**
 * Namehash of a label list (most specific first), computed from each label's
 * UTF-8 bytes. Used to check that decoded labels reproduce an event's node:
 * decoding replaces invalid UTF-8 with U+FFFD, which would not hash back.
 */
export function namehashFromLabels(labels: readonly string[]): string {
  let node: string = ROOT_NODE;
  for (let i = labels.length - 1; i >= 0; i--) {
    // stringToBytes, not toBytes: toBytes reads a label such as "0xc816" as hex.
    node = makeSubdomainNode(keccak256(stringToBytes(labels[i]!)), node);
  }
  return node;
}

// ─── ID Generation ──────────────────────────────────────────────────────────

export function makeResolverId(
  chainId: number,
  resolverAddress: string,
  node: string,
): string {
  return `${chainId}-${resolverAddress}-${node}`;
}

export function makeEventId(
  chainId: number,
  blockNumber: number,
  logIndex: number,
  transferIndex?: number,
): string {
  const parts = [chainId, blockNumber, logIndex];
  if (transferIndex !== undefined) {
    return `${parts.join("-")}-${transferIndex}`;
  }
  return parts.join("-");
}

export function makeRegistrationId(labelHash: string, node: string): string {
  // Use node for cross-registrar uniqueness
  return node;
}

// ─── Label Encoding ─────────────────────────────────────────────────────────

export function encodeLabelHash(labelHash: string): string {
  return `[${labelHash.slice(2)}]`;
}

// ─── Account Upsert ─────────────────────────────────────────────────────────

export function upsertAccount(context: handlerContext, address: string): void {
  const existing = context.Subgraph_account.getOrCreate({
    id: address,
  });
  // getOrCreate handles the upsert - if exists returns existing, else creates
  // But since Account only has id, we can just set it unconditionally
  context.Subgraph_account.set({ id: address });
}

// ─── Resolver Upsert ────────────────────────────────────────────────────────

export async function upsertResolver(
  context: handlerContext,
  values: {
    id: string;
    domain_id: string;
    address: string;
    addr_id?: string | undefined;
    contentHash?: string | undefined;
    coinTypes?: readonly bigint[] | undefined;
    texts?: readonly string[] | undefined;
  },
): Promise<{
  id: string;
  domain_id: string;
  address: string;
  addr_id: string | undefined;
  contentHash: string | undefined;
  texts: readonly string[] | undefined;
  coinTypes: readonly bigint[] | undefined;
}> {
  const existing = await context.Subgraph_resolver.get(values.id);
  if (existing) {
    const updated = {
      ...existing,
      ...values,
    };
    context.Subgraph_resolver.set(updated);
    return updated;
  }
  const newResolver = {
    id: values.id,
    domain_id: values.domain_id,
    address: values.address,
    addr_id: values.addr_id,
    contentHash: values.contentHash,
    texts: values.texts,
    coinTypes: values.coinTypes,
  };
  context.Subgraph_resolver.set(newResolver);
  return newResolver;
}

// ─── Registration Upsert ────────────────────────────────────────────────────

export async function upsertRegistration(
  context: handlerContext,
  values: {
    id: string;
    domain_id: string;
    registrationDate: bigint;
    expiryDate: bigint;
    registrant_id: string;
    labelName?: string | undefined;
    cost?: bigint | undefined;
  },
): Promise<void> {
  const existing = await context.Subgraph_registration.get(values.id);
  if (existing) {
    setRegistration(context, {
      ...existing,
      ...values,
    });
  } else {
    setRegistration(context, {
      id: values.id,
      domain_id: values.domain_id,
      registrationDate: values.registrationDate,
      expiryDate: values.expiryDate,
      registrant_id: values.registrant_id,
      labelName: values.labelName,
      cost: values.cost,
    });
  }
}

// ─── Shared Event Values ────────────────────────────────────────────────────

export function sharedEventValues(
  chainId: number,
  event: {
    block: { number: number; timestamp: number };
    logIndex: number;
    transaction: { hash: string };
  },
) {
  return {
    id: makeEventId(chainId, event.block.number, event.logIndex),
    blockNumber: event.block.number,
    transactionID: event.transaction.hash,
    timestamp: BigInt(event.block.timestamp),
  };
}

// ─── Domain Empty Check / Garbage Collection ────────────────────────────────

export function isDomainEmpty(domain: Domain): boolean {
  return (
    domain.resolver_id === undefined &&
    domain.owner_id === ZERO_ADDRESS &&
    domain.subdomainCount === 0
  );
}

export async function recursivelyRemoveEmptyDomainFromParentSubdomainCount(
  context: handlerContext,
  node: string,
): Promise<void> {
  const domain = await context.Subgraph_domain.get(node);
  if (!domain) return;

  if (isDomainEmpty(domain) && domain.parent_id !== undefined) {
    const parent = await context.Subgraph_domain.get(domain.parent_id);
    if (parent) {
      setDomain(context, {
        ...parent,
        subdomainCount: parent.subdomainCount - 1,
      });
    }

    // recurse to parent
    return recursivelyRemoveEmptyDomainFromParentSubdomainCount(
      context,
      domain.parent_id,
    );
  }
}

/**
 * Mirror of the removal above: a previously empty domain became non-empty, so
 * it counts towards its parent again. If the parent was itself empty it
 * becomes non-empty and counts towards the grandparent.
 */
export async function recursivelyAddNonEmptyDomainToParentSubdomainCount(
  context: handlerContext,
  node: string,
): Promise<void> {
  const domain = await context.Subgraph_domain.get(node);
  if (!domain || domain.parent_id === undefined) return;

  const parent = await context.Subgraph_domain.get(domain.parent_id);
  if (!parent) return;

  const parentWasEmpty = isDomainEmpty(parent);
  setDomain(context, {
    ...parent,
    subdomainCount: parent.subdomainCount + 1,
  });

  if (parentWasEmpty) {
    await recursivelyAddNonEmptyDomainToParentSubdomainCount(context, parent.id);
  }
}

/**
 * Keep parent subdomain counts in step with a domain that has just been
 * updated. subdomainCount is the number of non-empty children, so it only
 * changes when a domain flips between empty and non-empty: repeated zero-owner
 * or zero-resolver events on an already-empty domain must not decrement again,
 * and re-claiming an emptied domain must count it again. `before` is the
 * domain as it was prior to the update.
 */
export async function syncParentSubdomainCountOnEmptinessChange(
  context: handlerContext,
  before: Domain,
): Promise<void> {
  const after = await context.Subgraph_domain.get(before.id);
  if (!after) return;

  const wasEmpty = isDomainEmpty(before);
  const isEmpty = isDomainEmpty(after);

  if (!wasEmpty && isEmpty) {
    await recursivelyRemoveEmptyDomainFromParentSubdomainCount(context, after.id);
  } else if (wasEmpty && !isEmpty) {
    await recursivelyAddNonEmptyDomainToParentSubdomainCount(context, after.id);
  }
}

// ─── Utility ────────────────────────────────────────────────────────────────

export function bigintMax(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export function uniq<T>(arr: readonly T[]): T[] {
  return [...new Set(arr)];
}

// Coin types or text keys a record lists. Every update rewrites the whole list, and any
// contract can emit the events that extend it. The values themselves are not limited.
export const MAX_LISTED_KEYS = 1000;

/** The list with the value added: the same list if it has it, is full, or the value is oversized. */
export function addToList<T extends string | bigint>(list: readonly T[] | undefined, value: T): readonly T[] | undefined {
  if (list && (list.length >= MAX_LISTED_KEYS || list.includes(value))) return list;
  if (typeof value === "string" && !isIndexable(value)) return list;
  return [...(list ?? []), value];
}

// ─── Name Preimage ──────────────────────────────────────────────────────────

/**
 * Shared logic for controller NameRegistered/NameRenewed events that provide
 * the plaintext label. Updates the Domain's labelName/name and the
 * Registration's labelName/cost.
 */
export async function setNamePreimage(
  context: handlerContext,
  labelName: string,
  labelHash: string,
  cost: bigint,
  managedNode: string,
  managedName: string,
): Promise<void> {
  const node = makeSubdomainNode(labelHash, managedNode);
  const domain = await context.Subgraph_domain.get(node);
  if (!domain) return;

  // Labels that do not round-trip to the node (dots, brackets, null bytes) or
  // are too long to index are treated as unknown and keep the [labelhash] form.
  const sanitizedLabel = isInterpretableLabel(labelName)
    ? indexableOrUndefined(labelName)
    : undefined;

  // Fall back to the [labelhash] form when the qualified name is too long
  const name =
    indexableOrUndefined(
      `${sanitizedLabel ?? encodeLabelHash(labelHash)}.${managedName}`,
    ) ?? `${encodeLabelHash(labelHash)}.${managedName}`;

  // Update Domain labelName and name if different
  if (domain.labelName !== sanitizedLabel || domain.name !== name) {
    setDomain(context, {
      ...domain,
      labelName: sanitizedLabel,
      name,
    });
  }

  // Update Registration labelName and cost
  const registrationId = makeRegistrationId(labelHash, node);
  const registration = await context.Subgraph_registration.get(registrationId);
  if (registration) {
    setRegistration(context, {
      ...registration,
      labelName: sanitizedLabel,
      cost,
    });
  }
}

// ─── String Utilities ───────────────────────────────────────────────────────

export function hasNullByte(str: string): boolean {
  return str.includes("\0");
}

export function stripNullBytes(str: string): string {
  return str.replace(/\0/g, "");
}

export function emptyToUndefined(str: string | undefined): string | undefined {
  return str === undefined || str === "" || str === "0x" ? undefined : str;
}

/**
 * A label is only usable as a display name if joining it with "." and hashing
 * round-trips to its node. Labels with a dot, brackets, a null byte or empty
 * labels do not, so they are treated as unknown ([labelhash] form).
 */
export function isInterpretableLabel(label: string): boolean {
  return label !== "" && !/[.\[\]\0]/.test(label);
}

/**
 * Postgres btree rows are capped at ~2.7 KB after compression, so any
 * user-controlled String column with @index (domain.name, domain.labelName,
 * registration.labelName, reverse_name_record.value) must stay well below it.
 * ENS does not bound label length on-chain, so spam registrations can exceed it.
 */
export const MAX_INDEXED_STRING_BYTES = 1024;

export function isIndexable(str: string): boolean {
  return Buffer.byteLength(str, "utf8") <= MAX_INDEXED_STRING_BYTES;
}

/**
 * Returns undefined for values too long to index. Callers treat that as an
 * unknown value, the same as an unresolved label hash.
 */
export function indexableOrUndefined(
  str: string | undefined,
): string | undefined {
  return str !== undefined && isIndexable(str) ? str : undefined;
}

// ─── DNS Decoding ──────────────────────────────────────────────────────────

/**
 * Decode a DNS wire-format encoded name (hex bytes) into an array of labels.
 * e.g. 0x03666f6f03657468​00 → ["foo", "eth"]
 */
export function decodeDnsEncodedName(data: string): string[] {
  const hex = data.startsWith("0x") ? data.slice(2) : data;
  const bytes = Buffer.from(hex, "hex");
  const labels: string[] = [];
  let offset = 0;

  while (offset < bytes.length) {
    const labelLen = bytes[offset]!;
    offset += 1;
    if (labelLen === 0) break;
    if (offset + labelLen > bytes.length) break;

    const labelBytes = bytes.subarray(offset, offset + labelLen);
    offset += labelLen;
    labels.push(labelBytes.toString("utf8"));
  }

  return labels;
}

// ─── Root Domain ───────────────────────────────────────────────────────────

/**
 * Ensure the root domain (0x000...000) exists. Idempotent — skips if
 * the root domain has already been created.
 */
export async function ensureRootDomain(
  context: handlerContext,
  timestamp: bigint,
): Promise<void> {
  const existingRoot = await context.Subgraph_domain.get(ROOT_NODE);
  if (!existingRoot) {
    upsertAccount(context, ZERO_ADDRESS);
    setDomain(context, {
      id: ROOT_NODE,
      name: undefined,
      labelName: undefined,
      labelhash: undefined,
      parent_id: undefined,
      subdomainCount: 0,
      resolvedAddress_id: undefined,
      resolver_id: undefined,
      ttl: undefined,
      isMigrated: true,
      createdAt: timestamp,
      owner_id: ZERO_ADDRESS,
      registrant_id: undefined,
      wrappedOwner_id: undefined,
      expiryDate: undefined,
    });
  }
}
