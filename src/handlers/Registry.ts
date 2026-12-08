import { indexer } from "envio";
import type { handlerContext } from "../lib/helpers";
import { knownLabel } from "../lib/labels";

import {
  makeSubdomainNode,
  ROOT_NODE,
  ZERO_ADDRESS,
  ETH_NODE,
  encodeLabelHash,
  indexableOrUndefined,
  namespaceForNewDomain,
  upsertAccount,
  makeResolverId,
  upsertResolver,
  sharedEventValues,
  recursivelyRemoveEmptyDomainFromParentSubdomainCount,
  syncParentSubdomainCountOnEmptinessChange,
  makeEventId,
  ensureRootDomain,
  setDomain,
} from "../lib/helpers";

import {
  upsertDomainResolverRelation,
  migrateNode,
  nodeIsMigrated,
} from "../lib/protocol-acceleration";
import { isSink } from "../lib/legacy-governance";
import { isGovernedByV2 } from "../lib/legacy-projection";

// ─── Root Node Initialization ────────────────────────────────────────────────
// We track whether the root node has been created so we can initialize it on
// the very first NewOwner event from the old registry.

const rootNodeInitializedChains = new Set<number>();

// ─── Registry owner, ENSv2-era rules ─────────────────────────────────────────

/**
 * The domain row after a registry owner change (ens-subgraph 16846b1
 * src/ensRegistry.ts applyRegistryOwner). A sink keeps a .eth name's owner and
 * deletes a subname with the ENSv1 convention.
 */
function applyRegistryOwner<D extends { owner_id: string; wrappedOwner_id?: string | undefined; expiryDate?: bigint | undefined; id: string }>(
  context: handlerContext,
  domain: D,
  parentNode: string | undefined,
  owner: string,
  sink: boolean,
): D {
  if (!sink) {
    // A wrapped name's registry owner is the NameWrapper. The registry can move it
    // elsewhere without a NameWrapper event (a parent's setSubnodeOwner on a subname
    // whose PARENT_CANNOT_CONTROL fuse is not burned); the wrapped state then goes
    // (src/ensRegistry.ts detachWrappedStateIfLeftWrapper).
    if (domain.wrappedOwner_id && owner !== domain.owner_id) {
      context.Subgraph_wrapped_domain.deleteUnsafe(domain.id);
      return { ...domain, owner_id: owner, wrappedOwner_id: undefined };
    }
    return { ...domain, owner_id: owner };
  }
  if (parentNode === ETH_NODE) return domain;
  if (domain.wrappedOwner_id) {
    context.Subgraph_wrapped_domain.deleteUnsafe(domain.id);
    return { ...domain, owner_id: ZERO_ADDRESS, wrappedOwner_id: undefined, expiryDate: undefined };
  }
  return { ...domain, owner_id: ZERO_ADDRESS };
}

// ─── Old registry after migration ───────────────────────────────────────────

/**
 * An old-registry Transfer, NewResolver or NewTTL applies only to a domain that exists
 * and has not moved to the new registry; the root node always takes NewResolver, and
 * is created if missing (ens-subgraph 16846b1 src/ensRegistry.ts handleTransferOldRegistry,
 * handleNewResolverOldRegistry, handleNewTTLOldRegistry). Otherwise nothing is written.
 */
async function oldRegistryEventApplies(context: handlerContext, node: string, rootAllowed: boolean): Promise<boolean> {
  const domain = await context.Subgraph_domain.get(node);
  // getDomain creates the root on first use; any other missing domain is skipped.
  if (!domain) return node === ROOT_NODE;
  return (rootAllowed && node === ROOT_NODE) || !domain.isMigrated;
}

// ─── Shared NewOwner Handler ────────────────────────────────────────────────

async function handleNewOwner(
  event: {
    params: { node: string; label: string; owner: string };
    block: { number: number; timestamp: number };
    chainId: number;
    logIndex: number;
    transaction: { hash: string };
    srcAddress: string;
  },
  context: handlerContext,
  isMigrated: boolean,
): Promise<void> {
  const { label: labelHash, node: parentNode, owner } = event.params;

  // Compute the subdomain node from labelHash + parentNode
  const node = makeSubdomainNode(labelHash, parentNode);

  // Ensure the root domain exists on the first event per chain
  if (!rootNodeInitializedChains.has(event.chainId)) {
    rootNodeInitializedChains.add(event.chainId);
    await ensureRootDomain(context, BigInt(event.block.timestamp));
  }

  // Upsert account for the new owner
  upsertAccount(context, owner);

  // A live ENSv2 name is the ENSv2 projection's: only the event row is written
  // (ens-subgraph 16846b1 src/legacyGovernance.ts, src/ensRegistry.ts).
  if (await isGovernedByV2(context, event.chainId, node)) {
    context.Subgraph_new_owner.set({
      ...sharedEventValues(event.chainId, event),
      parentDomain_id: parentNode,
      domain_id: node,
      owner_id: owner,
    });
    return;
  }

  // Load existing domain
  const domain = await context.Subgraph_domain.get(node);
  const existedBefore = domain !== undefined;

  // A sink (the Graveyard, a migration controller) never becomes the owner: a .eth
  // name handed to one keeps its owner, a subname handed to one is deleted (owner
  // 0x0, wrapped state removed). ens-subgraph 16846b1 src/ensRegistry.ts
  // applyRegistryOwner. The NewOwner event row keeps the raw owner.
  const sink = isSink(event.chainId, owner);
  const newOwner = sink ? ZERO_ADDRESS : owner;

  if (domain) {
    // For the old registry (isMigrated=false): if the domain has already been
    // migrated to the new registry, skip this event entirely.
    if (!isMigrated && domain.isMigrated) {
      return;
    }

    // Update owner and migration status
    setDomain(context, applyRegistryOwner(context, { ...domain, isMigrated }, parentNode, owner, sink));
  } else {
    // Domain does not yet exist -- create it

    // Look up the parent domain to construct the name
    const parent = await context.Subgraph_domain.get(parentNode);

    // Construct the name from the parent's name + the label. The event carries only the
    // label's hash: its text comes from the label table, and an unknown one stays encoded.
    const labelName = knownLabel(labelHash);
    const label = labelName ?? encodeLabelHash(labelHash);
    const name =
      indexableOrUndefined(
        parent?.name ? `${label}.${parent.name}` : label,
      ) ?? label;

    setDomain(context, {
      id: node,
      name,
      labelName,
      labelhash: labelHash,
      parent_id: parentNode,
      subdomainCount: 0,
      resolvedAddress_id: undefined,
      resolver_id: undefined,
      ttl: undefined,
      isMigrated,
      createdAt: BigInt(event.block.timestamp),
      owner_id: newOwner,
      registrant_id: undefined,
      wrappedOwner_id: undefined,
      expiryDate: undefined,
      namespace: namespaceForNewDomain(node, parentNode, parent?.namespace),
    });

    // Increment parent's subdomain count
    if (parent) {
      setDomain(context, {
        ...parent,
        subdomainCount: parent.subdomainCount + 1,
      });
    }
  }

  // Keep parent subdomain counts in step. A new domain was counted on
  // creation, so only a zero owner needs undoing; an existing domain only
  // changes the count when it flips between empty and non-empty.
  if (domain && existedBefore) {
    await syncParentSubdomainCountOnEmptinessChange(context, domain);
  } else if (newOwner === ZERO_ADDRESS) {
    await recursivelyRemoveEmptyDomainFromParentSubdomainCount(context, node);
  }

  // Log the NewOwner event entity
  context.Subgraph_new_owner.set({
    ...sharedEventValues(event.chainId, event),
    parentDomain_id: parentNode,
    domain_id: node,
    owner_id: owner,
  });

  // PA: track migration from RegistryOld → Registry (ENS Root only)
  if (isMigrated && event.chainId === 1) {
    migrateNode(context, node);
  }
}

// ─── RegistryOld.NewOwner ───────────────────────────────────────────────────

indexer.onEvent(
  { contract: "RegistryOld", event: "NewOwner" },
  async ({ event, context }) => {
    await handleNewOwner(event, context, false);
  },
);

// ─── Registry.NewOwner ──────────────────────────────────────────────────────

indexer.onEvent(
  { contract: "Registry", event: "NewOwner" },
  async ({ event, context }) => {
    await handleNewOwner(event, context, true);
  },
);

// ─── Shared Transfer Handler ────────────────────────────────────────────────

async function handleTransfer(
  event: {
    params: { node: string; owner: string };
    block: { number: number; timestamp: number };
    chainId: number;
    logIndex: number;
    transaction: { hash: string };
    srcAddress: string;
  },
  context: handlerContext,
): Promise<void> {
  const { node, owner } = event.params;

  // Upsert account for the new owner
  upsertAccount(context, owner);

  // A live ENSv2 name is the ENSv2 projection's: only the event row is written
  // (ens-subgraph 16846b1 src/legacyGovernance.ts, src/ensRegistry.ts).
  if (await isGovernedByV2(context, event.chainId, node)) {
    context.Subgraph_transfer.set({
      ...sharedEventValues(event.chainId, event),
      domain_id: node,
      owner_id: owner,
    });
    return;
  }

  // Ensure domain exists and update owner
  const domain = await context.Subgraph_domain.get(node);
  const sink = isSink(event.chainId, owner);
  if (domain) {
    setDomain(context, applyRegistryOwner(context, domain, domain.parent_id, owner, sink));
  } else {
    // Domain not yet seen -- create a minimal record
    setDomain(context, {
      id: node,
      name: undefined,
      labelName: undefined,
      labelhash: undefined,
      parent_id: undefined,
      subdomainCount: 0,
      resolvedAddress_id: undefined,
      resolver_id: undefined,
      ttl: undefined,
      isMigrated: false,
      createdAt: BigInt(event.block.timestamp),
      owner_id: sink ? ZERO_ADDRESS : owner,
      registrant_id: undefined,
      wrappedOwner_id: undefined,
      expiryDate: undefined,
    });
  }

  // Keep parent subdomain counts in step (a minimal record created above has
  // no parent, so there is nothing to adjust for it)
  if (domain) {
    await syncParentSubdomainCountOnEmptinessChange(context, domain);
  }

  // Log the Transfer event entity
  context.Subgraph_transfer.set({
    ...sharedEventValues(event.chainId, event),
    domain_id: node,
    owner_id: owner,
  });
}

// ─── RegistryOld.Transfer ───────────────────────────────────────────────────

indexer.onEvent(
  { contract: "RegistryOld", event: "Transfer" },
  async ({ event, context }) => {
    if (!(await oldRegistryEventApplies(context, event.params.node, false))) return;
    await handleTransfer(event, context);
  },
);

// ─── Registry.Transfer ──────────────────────────────────────────────────────

indexer.onEvent(
  { contract: "Registry", event: "Transfer" },
  async ({ event, context }) => {
    await handleTransfer(event, context);
  },
);

// ─── Shared NewResolver Handler ─────────────────────────────────────────────

async function handleNewResolver(
  event: {
    params: { node: string; resolver: string };
    block: { number: number; timestamp: number };
    chainId: number;
    logIndex: number;
    transaction: { hash: string };
    srcAddress: string;
  },
  context: handlerContext,
  isOldRegistry: boolean = false,
): Promise<void> {
  const { node, resolver: resolverAddress } = event.params;
  const isZeroResolver = resolverAddress === ZERO_ADDRESS;

  const resolverId = makeResolverId(event.chainId, resolverAddress, node);

  // A live ENSv2 name is the ENSv2 projection's: only the event row is written
  // (ens-subgraph 16846b1 src/legacyGovernance.ts, src/ensRegistry.ts).
  // The resolver relation used for resolution is still kept.
  if (await isGovernedByV2(context, event.chainId, node)) {
    context.Subgraph_new_resolver.set({
      ...sharedEventValues(event.chainId, event),
      domain_id: node,
      resolver_id: isZeroResolver ? ZERO_ADDRESS : resolverId,
    });
    upsertDomainResolverRelation(context, event.chainId, event.srcAddress, node, resolverAddress);
    return;
  }

  // Load the domain (it should exist from a prior NewOwner event)
  const domain = await context.Subgraph_domain.get(node);

  if (isZeroResolver) {
    // Clear the domain's resolver and resolved address references
    if (domain) {
      setDomain(context, {
        ...domain,
        resolver_id: undefined,
        resolvedAddress_id: undefined,
      });
    }

    // Keep parent subdomain counts in step
    if (domain) {
      await syncParentSubdomainCountOnEmptinessChange(context, domain);
    }
  } else {
    // Upsert the resolver record
    const resolver = await upsertResolver(context, {
      id: resolverId,
      domain_id: node,
      address: resolverAddress,
    });

    // Update domain to point to the new resolver
    if (domain) {
      setDomain(context, {
        ...domain,
        resolver_id: resolverId,
        resolvedAddress_id: resolver.addr_id,
      });
      await syncParentSubdomainCountOnEmptinessChange(context, domain);
    }
  }

  // Log the NewResolver entity
  // NOTE: for subgraph compatibility, when the resolver is the zero address
  // we still log a resolver_id pointing to the zero address string, matching
  // the original subgraph behavior (even though no Resolver entity exists for it).
  context.Subgraph_new_resolver.set({
    ...sharedEventValues(event.chainId, event),
    domain_id: node,
    resolver_id: isZeroResolver ? ZERO_ADDRESS : resolverId,
  });

  // PA: track domain-resolver relationship
  // For RegistryOld on ENS Root: skip PA update if node is migrated
  if (isOldRegistry && event.chainId === 1) {
    const migrated = await nodeIsMigrated(context, node);
    if (migrated) return;
  }

  upsertDomainResolverRelation(
    context,
    event.chainId,
    event.srcAddress,
    node,
    resolverAddress,
  );
}

// ─── RegistryOld.NewResolver ────────────────────────────────────────────────

indexer.onEvent(
  { contract: "RegistryOld", event: "NewResolver" },
  async ({ event, context }) => {
    if (await oldRegistryEventApplies(context, event.params.node, true)) {
      await handleNewResolver(event, context, true);
      return;
    }
    // The subgraph tables ignore it; the resolver relation keeps its own rule
    // (old-registry rows only for nodes that never migrated).
    if (!(await nodeIsMigrated(context, event.params.node))) {
      upsertDomainResolverRelation(context, event.chainId, event.srcAddress, event.params.node, event.params.resolver);
    }
  },
);

// ─── Registry.NewResolver ───────────────────────────────────────────────────

indexer.onEvent(
  { contract: "Registry", event: "NewResolver" },
  async ({ event, context }) => {
    await handleNewResolver(event, context, false);
  },
);

// ─── Shared NewTTL Handler ──────────────────────────────────────────────────

async function handleNewTTL(
  event: {
    params: { node: string; ttl: bigint };
    block: { number: number; timestamp: number };
    chainId: number;
    logIndex: number;
    transaction: { hash: string };
    srcAddress: string;
  },
  context: handlerContext,
): Promise<void> {
  const { node, ttl } = event.params;

  // Update the domain's TTL (not for a live ENSv2 name, src/ensRegistry.ts handleNewTTL)
  const domain = await context.Subgraph_domain.get(node);
  if (domain && !(await isGovernedByV2(context, event.chainId, node))) {
    setDomain(context, {
      ...domain,
      ttl,
    });
  }

  // Log the NewTTL event entity
  context.Subgraph_new_ttl.set({
    ...sharedEventValues(event.chainId, event),
    domain_id: node,
    ttl,
  });
}

// ─── RegistryOld.NewTTL ────────────────────────────────────────────────────

indexer.onEvent(
  { contract: "RegistryOld", event: "NewTTL" },
  async ({ event, context }) => {
    if (!(await oldRegistryEventApplies(context, event.params.node, false))) return;
    await handleNewTTL(event, context);
  },
);

// ─── Registry.NewTTL ───────────────────────────────────────────────────────

indexer.onEvent(
  { contract: "Registry", event: "NewTTL" },
  async ({ event, context }) => {
    await handleNewTTL(event, context);
  },
);
