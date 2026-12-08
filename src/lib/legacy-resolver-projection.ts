// ENSv2 resolver records in the legacy (subgraph-shaped) Resolver row, as the ENS
// subgraph does it (ensdomains/ens-subgraph v2.3.4: src/ensv2ResolverProjection.ts
// attachDomainResolver, projectEffectiveRecord, refreshDefaultRecordConsumers,
// replaceLegacyResolverSnapshot, clearLegacyResolverSnapshot).
//
// A Domain whose resolver is <resolver>-<node> gets a legacy Resolver row for it. If the
// resolver is a PermissionedResolver, the row is a snapshot of the record it answers
// with for the node: the node's own linked record, else its default record (the record
// linked to the root node). The snapshot holds addr (the 20-byte coin type 60 address,
// else the ENSIP-19 default EVM address), coinTypes and texts (every key ever set,
// cleared ones included) and contentHash; Domain.resolvedAddress is the addr. With
// neither record, the snapshot is empty. A node-keyed resolver (no link for the node or
// the root) keeps the row its own events build, and Domain.resolvedAddress takes that
// row's addr.
//
// A record is copied to at most MAX_FOLLOWERS names (src/lib/followers.ts). A name past
// that has an empty snapshot; /v1/resolve reads the record itself and is not affected.
import type { handlerContext } from "./helpers";
import { ROOT_NODE, setDomain, upsertAccount, upsertResolver } from "./helpers";
import { follow, followers, recordKey, resolverKey } from "./followers";

const isAddress20 = (v: string | undefined) => v !== undefined && /^0x[0-9a-fA-F]{40}$/.test(v);
// ENSIP-19 default EVM coin type (1 << 31).
const DEFAULT_EVM_COIN_TYPE = 2147483648n;

type Link = Awaited<ReturnType<handlerContext["V2_record_link"]["get"]>>;

// A link answers with a record unless it was unlinked (record 0).
const linksRecord = (link: Link) => !!link && link.active && !link.record_id.endsWith("-0");

/**
 * Bring the legacy Resolver row for (resolver, node) in line with the ENSv2 record the
 * resolver answers with for the node. Does nothing unless the node's legacy Domain
 * points at this resolver (loadEligibleLegacyResolver).
 */
export async function refreshLegacyResolverSnapshot(
  context: handlerContext,
  chainId: number,
  resolverAddress: string,
  node: string,
): Promise<void> {
  const resolver = resolverAddress.toLowerCase();
  const resolverId = `${chainId}-${resolver}-${node}`;
  const domain = await context.Subgraph_domain.get(node);
  if (!domain || domain.resolver_id !== resolverId) return;
  const legacy = await upsertResolver(context, { id: resolverId, domain_id: node, address: resolver });

  // The record PermissionedResolver._record() picks (projectEffectiveRecord).
  const own = await context.V2_record_link.get(`${chainId}-${resolver}-${node}`);
  const fallback = node === ROOT_NODE ? undefined : await context.V2_record_link.get(`${chainId}-${resolver}-${ROOT_NODE}`);
  const followsDefault = node !== ROOT_NODE && (await follow(context, resolverKey(chainId, resolver), node));
  if (!own && !fallback) {
    // Node-keyed resolver: its own events keep the row; carry its addr over.
    if (domain.resolvedAddress_id !== legacy.addr_id) setDomain(context, { ...domain, resolvedAddress_id: legacy.addr_id });
    return;
  }
  const effective = linksRecord(own)
    ? (await follow(context, recordKey(own!.record_id), node)) ? own : undefined
    : linksRecord(fallback) && followsDefault ? fallback : undefined;
  const record = effective ? await context.V2_record.get(effective.record_id) : undefined;
  if (!record) {
    context.Subgraph_resolver.set({ ...legacy, addr_id: undefined, contentHash: undefined, texts: undefined, coinTypes: undefined });
    if (domain.resolvedAddress_id !== undefined) setDomain(context, { ...domain, resolvedAddress_id: undefined });
    return;
  }
  // addr() as PermissionedResolver answers it: the coin type 60 address, or the ENSIP-19
  // default EVM address when coin type 60 is unset. A cleared address has no row here.
  // (ens-subgraph v2.2.1 replaceLegacyResolverSnapshot)
  const eth = (await context.V2_record_address.get(`${record.id}-60`))?.value;
  const value = eth ?? (await context.V2_record_address.get(`${record.id}-${DEFAULT_EVM_COIN_TYPE}`))?.value;
  const addr = isAddress20(value) ? value!.toLowerCase() : undefined;
  if (addr) upsertAccount(context, addr);
  const coinTypes = record.coinTypesSeen && record.coinTypesSeen.length ? record.coinTypesSeen : undefined;
  const texts = record.textKeysSeen && record.textKeysSeen.length ? record.textKeysSeen : undefined;
  context.Subgraph_resolver.set({ ...legacy, addr_id: addr, contentHash: record.contenthash, coinTypes, texts });
  if (domain.resolvedAddress_id !== addr) setDomain(context, { ...domain, resolvedAddress_id: addr });
}

/**
 * The resolver's default record changed (relinked, unlinked or updated): refresh every
 * name pointed at the resolver that has no record of its own
 * (refreshDefaultRecordConsumers). A name follows the resolver from the moment it selects
 * it, so one that did before the resolver was deployed is included (v2.3.4).
 */
export async function refreshDefaultRecordConsumers(
  context: handlerContext,
  chainId: number,
  resolverAddress: string,
): Promise<void> {
  const resolver = resolverAddress.toLowerCase();
  for (const node of await followers(context, resolverKey(chainId, resolver))) {
    if (linksRecord(await context.V2_record_link.get(`${chainId}-${resolver}-${node}`))) continue;
    await refreshLegacyResolverSnapshot(context, chainId, resolver, node);
  }
}

/** The active links to a record, for the names that follow it, sorted by link id. */
export async function followingLinks(context: handlerContext, record: { id: string; resolver_id: string }) {
  const nodes = await followers(context, recordKey(record.id));
  const links = await Promise.all(nodes.map((node) => context.V2_record_link.get(`${record.resolver_id}-${node}`)));
  return links
    .filter((l) => l !== undefined && l.active && l.record_id === record.id)
    .map((l) => l!)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Refresh every node a record is linked to (projectRecordToActiveMemberships). */
export async function refreshRecordSnapshots(
  context: handlerContext,
  chainId: number,
  resolverAddress: string,
  record: { id: string; resolver_id: string },
): Promise<void> {
  for (const link of await followingLinks(context, record)) {
    await refreshLegacyResolverSnapshot(context, chainId, resolverAddress, link.node);
  }
  // Read from the root link itself, which may come after the record's first followers.
  const root = await context.V2_record_link.get(`${record.resolver_id}-${ROOT_NODE}`);
  if (root?.active && root.record_id === record.id) await refreshDefaultRecordConsumers(context, chainId, resolverAddress);
}
