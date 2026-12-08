import { keccak256, concat, stringToBytes } from "viem";
import { retireMovedProjection, syncLegacyProjection } from "./legacy-projection";
import type { Entity } from "envio";
import {
  ETH_NODE,
  ROOT_NODE,
  ZERO_ADDRESS,
  encodeLabelHash,
  isIndexable,
  isInterpretableLabel,
  type handlerContext,
} from "./helpers";
import { seedKind } from "./v2-deployments";

export type V2Registry = Entity<"V2_registry">;
export type V2Domain = Entity<"V2_domain">;
export type V2Edge = Entity<"V2_registry_edge">;

// How deep below a seed a registry can be and still get names.
export const MAX_REGISTRY_DEPTH = 64;

const VERSION_MASK = 0xffffffffn;

/** A tokenId with its version bits cleared (LibLabel.withVersion(id, 0)). */
export function storageIdOf(id: bigint): bigint {
  return id & ~VERSION_MASK;
}

export function toHex32(value: bigint): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

export function makeV2RegistryId(chainId: number, address: string): string {
  return `${chainId}-${address.toLowerCase()}`;
}

export function makeV2DomainId(chainId: number, registry: string, tokenId: bigint): string {
  return `${makeV2RegistryId(chainId, registry)}-${toHex32(storageIdOf(tokenId))}`;
}

export function makeV2EventId(chainId: number, block: number, logIndex: number): string {
  return `${chainId}-${block}-${logIndex}`;
}

export function childNode(parentNode: string, labelhash: string): string {
  return keccak256(concat([parentNode as `0x${string}`, labelhash as `0x${string}`]));
}

/** The label as it appears in a name. Uninterpretable and oversized labels stay encoded. */
export function displayLabel(label: string | undefined, labelhash: string): string {
  return label !== undefined && isInterpretableLabel(label) && isIndexable(label) ? label : encodeLabelHash(labelhash);
}

export function joinName(label: string, parentName: string): string {
  return parentName === "" ? label : `${label}.${parentName}`;
}

export function nullableAddress(address: string): string | undefined {
  const a = address.toLowerCase();
  return a === ZERO_ADDRESS ? undefined : a;
}

/**
 * Get or create a registry row. Seeds are proven from their first appearance;
 * every other registry starts unproven and waits for a link.
 */
export async function ensureV2Registry(
  context: handlerContext,
  chainId: number,
  address: string,
  created?: { block: number; timestamp: number },
): Promise<V2Registry> {
  const id = makeV2RegistryId(chainId, address);
  const existing = await context.V2_registry.get(id);
  if (existing) {
    if (created && existing.createdBlock === undefined) {
      const updated = {
        ...existing,
        createdBlock: created.block,
        createdTimestamp: BigInt(created.timestamp),
      };
      context.V2_registry.set(updated);
      return updated;
    }
    return existing;
  }
  const kind = seedKind(chainId, address);
  const seed =
    kind === "root"
      ? { proven: true, node: ROOT_NODE, name: "" }
      : kind === "eth"
        ? { proven: true, node: ETH_NODE, name: "eth" }
        : { proven: false, node: undefined, name: undefined };
  const row: V2Registry = {
    id,
    address: address.toLowerCase(),
    kind: kind ?? "user",
    proven: seed.proven,
    node: seed.node,
    name: seed.name,
    parentDomain_id: undefined,
    claimedParent: undefined,
    claimedLabel: undefined,
    claimMatchesLink: undefined,
    createdBlock: created?.block,
    createdTimestamp: created ? BigInt(created.timestamp) : undefined,
  };
  context.V2_registry.set(row);
  return row;
}

/** Name and node a domain has in its registry. Undefined until the registry is proven. */
export function nameInRegistry(
  registry: V2Registry,
  label: string | undefined,
  labelhash: string,
): { name: string | undefined; node: string | undefined } {
  if (!registry.proven || registry.node === undefined || registry.name === undefined) {
    return { name: undefined, node: undefined };
  }
  // The name is indexed, and every name below repeats it. One over the limit (a DNS name
  // has at most 255 bytes) gets no name and no node, and so neither does anything below.
  const name = joinName(displayLabel(label, labelhash), registry.name);
  if (!isIndexable(name)) return { name: undefined, node: undefined };
  return { name, node: childNode(registry.node, labelhash) };
}

/** Ensure the resolver row exists; mark it proven when a proven registry links to it. */
export async function ensureV2Resolver(
  context: handlerContext,
  chainId: number,
  address: string,
  opts: { discoveredVia: string; createdBlock?: number; linkedBlock?: number; proven?: boolean },
): Promise<void> {
  const id = makeV2RegistryId(chainId, address);
  const existing = await context.V2_resolver.get(id);
  if (existing) {
    const proven = existing.proven || opts.proven === true;
    const firstLinkedBlock = existing.firstLinkedBlock ?? opts.linkedBlock;
    const createdBlock = existing.createdBlock ?? opts.createdBlock;
    if (
      proven !== existing.proven ||
      firstLinkedBlock !== existing.firstLinkedBlock ||
      createdBlock !== existing.createdBlock
    ) {
      context.V2_resolver.set({ ...existing, proven, firstLinkedBlock, createdBlock });
    }
    return;
  }
  context.V2_resolver.set({
    id,
    address: address.toLowerCase(),
    proven: opts.proven === true,
    discoveredVia: opts.discoveredVia,
    createdBlock: opts.createdBlock,
    firstLinkedBlock: opts.linkedBlock,
  });
}

type Link = { edge: V2Edge; parentRegistry: V2Registry; parentDomain: V2Domain };

// How often a registry's names can be rewritten over its life. Any contract can emit
// registry events, and one link event rewrites every name below it, so without a limit
// a link switched on and off repeats that work for the price of one event. Past the
// limit the registry keeps its rows but loses its names for good.
export const MAX_REGISTRY_PUSHES = 64;

/** The domain a registry claims as its parent (ParentUpdated). */
function claimedDomainId(chainId: number, registry: V2Registry): string | undefined {
  const { claimedParent, claimedLabel } = registry;
  if (!claimedParent || !claimedLabel || !isIndexable(claimedLabel)) return undefined;
  return makeV2DomainId(chainId, claimedParent, BigInt(keccak256(stringToBytes(claimedLabel))));
}

/** The link from a domain to a registry, if it exists and is active. */
async function activeLink(context: handlerContext, registryId: string, parentDomainId: string): Promise<Link | undefined> {
  const edge = await context.V2_registry_edge.get(`${parentDomainId}-${registryId}`);
  if (!edge?.active) return undefined;
  const parentDomain = await context.V2_domain.get(parentDomainId);
  const parentRegistry = parentDomain && (await context.V2_registry.get(parentDomain.registry_id));
  return parentDomain && parentRegistry ? { edge, parentRegistry, parentDomain } : undefined;
}

/** Whether a link can name the registry: its parent is live, named and reaches a seed. */
async function namesRegistry(context: handlerContext, chainId: number, registryId: string, link: Link | undefined): Promise<boolean> {
  return (
    link !== undefined &&
    link.parentRegistry.proven &&
    link.parentDomain.status !== "UNREGISTERED" &&
    link.parentDomain.node !== undefined &&
    link.parentDomain.name !== undefined &&
    (await reachesSeedWithout(context, chainId, link.parentRegistry, registryId))
  );
}

/**
 * The link that names a registry. The link it claims with ParentUpdated wins, if that
 * link really exists: a claim alone proves nothing. Otherwise the registry keeps the link
 * it has, so nobody can take over its names by pointing their own name at it. Then comes
 * the link that triggered the visit (`via`). The other links are read only when the
 * registry lost the one it had, oldest first: a link becomes usable only through an event
 * or a parent's rename, and both visit the registry with that link as `via`.
 */
async function pickLink(
  context: handlerContext,
  chainId: number,
  registry: V2Registry,
  via: string | null | undefined,
  claimed: Link | undefined,
): Promise<Link | undefined> {
  if (claimed && (await namesRegistry(context, chainId, registry.id, claimed))) return claimed;
  for (const parentDomainId of [registry.parentDomain_id, via]) {
    if (!parentDomainId) continue;
    const link = await activeLink(context, registry.id, parentDomainId);
    if (await namesRegistry(context, chainId, registry.id, link)) return link;
  }
  if (!registry.proven && via !== undefined) return undefined;
  const edges = (await context.V2_registry_edge.getWhere({ childRegistry_id: { _eq: registry.id } }))
    .filter((e) => e.active)
    .sort((a, b) => a.linkedBlock - b.linkedBlock || (a.id < b.id ? -1 : 1));
  for (const edge of edges) {
    const link = await activeLink(context, registry.id, edge.parentDomain_id);
    if (await namesRegistry(context, chainId, registry.id, link)) return link;
  }
  return undefined;
}

/**
 * Recompute a registry's proven status and name from its live links, then push the
 * result down to its domains and child registries, breadth first.
 *
 * This is what makes names independent of event order: a label can be written
 * before its registry is linked, and it gets its name when the link arrives.
 *
 * `via` is the domain whose link changed. null: no link was added, so a registry with no
 * name has none to find. Left out: unknown, read every link.
 *
 * The walk ends because every step down follows a rename, and a registry is renamed at
 * most MAX_REGISTRY_PUSHES times.
 */
export async function propagateV2Registry(
  context: handlerContext,
  chainId: number,
  registryAddress: string,
  via?: string | null,
  at?: { block: { number: number; timestamp: number } },
): Promise<void> {
  const queue: { id: string; via: string | null | undefined }[] = [{ id: makeV2RegistryId(chainId, registryAddress), via }];
  for (let i = 0; i < queue.length; i++) {
    const children = await recomputeRegistry(context, chainId, queue[i]!.id, queue[i]!.via, at);
    // Writes are dropped during preload, so the walk would not see its own renames.
    if (context.isPreload) return;
    for (const [address, parentDomainId] of children) queue.push({ id: makeV2RegistryId(chainId, address), via: parentDomainId });
  }
}

/**
 * Whether a parent registry's own path reaches a seed without passing through
 * `childId`. A link from inside a registry's subtree (a self-link, or a cycle of
 * registries) cannot prove it: the stored proof of that parent depends on the child.
 */
async function reachesSeedWithout(
  context: handlerContext,
  chainId: number,
  parent: V2Registry,
  childId: string,
): Promise<boolean> {
  const visited = new Set<string>();
  let current: V2Registry | undefined = parent;
  for (let i = 0; current && i <= MAX_REGISTRY_DEPTH; i++) {
    if (current.id === childId || visited.has(current.id)) return false;
    if (seedKind(chainId, current.address)) return true;
    if (!current.proven || !current.parentDomain_id) return false;
    visited.add(current.id);
    const parentDomain = await context.V2_domain.get(current.parentDomain_id);
    current = parentDomain ? await context.V2_registry.get(parentDomain.registry_id) : undefined;
  }
  return false;
}

/** Returns the child registries to visit next, each with the domain that links it. */
async function recomputeRegistry(
  context: handlerContext,
  chainId: number,
  id: string,
  via: string | null | undefined,
  at: { block: { number: number; timestamp: number } } | undefined,
): Promise<[string, string][]> {
  const registry = await context.V2_registry.get(id);
  if (!registry || seedKind(chainId, registry.address)) return [];

  const claimedId = claimedDomainId(chainId, registry);
  const claimed = claimedId ? await activeLink(context, id, claimedId) : undefined;
  const pushes = (await context.Internal_v2_registry_push.get(id))?.count ?? 0;
  const link = pushes < MAX_REGISTRY_PUSHES ? await pickLink(context, chainId, registry, via, claimed) : undefined;
  const updated: V2Registry = {
    ...registry,
    proven: link !== undefined,
    node: link?.parentDomain.node,
    name: link?.parentDomain.name,
    parentDomain_id: link?.parentDomain.id,
    claimMatchesLink: registry.claimedParent === undefined ? undefined : claimed !== undefined,
  };
  const nameChanged =
    updated.proven !== registry.proven || updated.node !== registry.node || updated.name !== registry.name;
  if (
    nameChanged ||
    updated.parentDomain_id !== registry.parentDomain_id ||
    updated.claimMatchesLink !== registry.claimMatchesLink
  ) {
    context.V2_registry.set(updated);
  }
  if (!nameChanged) return [];
  context.Internal_v2_registry_push.set({ id, count: pushes + 1 });
  if (pushes === MAX_REGISTRY_PUSHES) context.log.warn(`registry ${id} was renamed ${pushes} times: its names are dropped`);

  // Every domain first, then the children: a child linked from two of them is visited
  // once both have their new name.
  const children = new Map<string, string>();
  for (const domain of await context.V2_domain.getWhere({ registry_id: { _eq: id } })) {
    const { name, node } = nameInRegistry(updated, domain.label, domain.labelhash);
    if (name !== domain.name || node !== domain.node) {
      const row = { ...domain, name, node };
      context.V2_domain.set(row);
      if (at) {
        await retireMovedProjection(context, chainId, domain.node, node, at);
        await syncLegacyProjection(context, chainId, row, at);
      }
    }
    if (updated.proven && domain.resolver) {
      await ensureV2Resolver(context, chainId, domain.resolver, {
        discoveredVia: "ResolverUpdated",
        proven: true,
      });
    }
    if (domain.subregistry) children.set(`${domain.subregistry} ${domain.id}`, domain.id);
  }
  return [...children].map(([key, domainId]) => [key.split(" ")[0]!, domainId]);
}

/** Upsert the link from a domain to a child registry and re-derive the child. */
export async function setV2Edge(
  context: handlerContext,
  chainId: number,
  parentDomainId: string,
  childAddress: string,
  active: boolean,
  meta: { block: number; timestamp: number; sender?: string },
): Promise<void> {
  const childRegistryId = makeV2RegistryId(chainId, childAddress);
  const id = `${parentDomainId}-${childRegistryId}`;
  const existing = await context.V2_registry_edge.get(id);
  if (existing) {
    context.V2_registry_edge.set({
      ...existing,
      active,
      linkedBlock: active ? meta.block : existing.linkedBlock,
      linkedTimestamp: active ? BigInt(meta.timestamp) : existing.linkedTimestamp,
      unlinkedBlock: active ? undefined : meta.block,
      sender: meta.sender ?? existing.sender,
    });
  } else if (active) {
    context.V2_registry_edge.set({
      id,
      parentDomain_id: parentDomainId,
      childRegistry_id: childRegistryId,
      active: true,
      linkedBlock: meta.block,
      linkedTimestamp: BigInt(meta.timestamp),
      unlinkedBlock: undefined,
      sender: meta.sender,
    });
  }
  await propagateV2Registry(context, chainId, childAddress, active ? parentDomainId : null, { block: { number: meta.block, timestamp: meta.timestamp } });
}

export { ROOT_NODE };
