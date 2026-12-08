// The names that follow a source: the nodes linked to an ENSv2 record, or the names
// pointed at a resolver (for its default record). A change to the source is copied to
// every follower. Any contract can emit the events that add followers and the ones that
// change the source, so a source keeps its first MAX_FOLLOWERS names. Later names are
// refused: they get no copy, so nothing they show can be out of date.
// (ens-subgraph v2.3.5 sets the same limit.)
import type { handlerContext } from "./helpers";

export const MAX_FOLLOWERS = 100;

export const recordKey = (recordRowId: string) => `record/${recordRowId}`;
export const resolverKey = (chainId: number, resolver: string) => `resolver/${chainId}-${resolver}`;

/** Add a node to a source's followers. False when the source is full. */
export async function follow(context: handlerContext, key: string, node: string): Promise<boolean> {
  if (await context.Internal_v2_follower.get(`${key}/${node}`)) return true;
  const index = (await context.Internal_v2_follower.get(key))?.index ?? 0;
  if (index >= MAX_FOLLOWERS) return false;
  context.Internal_v2_follower.set({ id: `${key}/${node}`, node, index });
  context.Internal_v2_follower.set({ id: `${key}/${index}`, node, index });
  context.Internal_v2_follower.set({ id: key, node: undefined, index: index + 1 });
  return true;
}

/** Every node that ever followed the source. The caller checks that it still does. */
export async function followers(context: handlerContext, key: string): Promise<string[]> {
  const count = (await context.Internal_v2_follower.get(key))?.index ?? 0;
  const rows = await Promise.all(Array.from({ length: count }, (_, i) => context.Internal_v2_follower.get(`${key}/${i}`)));
  return rows.flatMap((r) => (r?.node ? [r.node] : []));
}
