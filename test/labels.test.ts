import { describe, expect, it } from "vitest";
import { createTestIndexer } from "envio";
import { keccak256, namehash, stringToBytes } from "viem";
import { knownLabel } from "../src/lib/labels";

const hashOf = (label: string) => keccak256(stringToBytes(label));

describe("label table", () => {
  it("knows labels that no event carries, and nothing it cannot prove", () => {
    for (const label of ["eth", "quote", "earth", "consulting", "stateofus"]) expect(knownLabel(hashOf(label))).toBe(label);
    expect(knownLabel(hashOf("no-such-label-8f2e1c7a"))).toBeUndefined();
    // Same first 8 bytes as a known label, different hash.
    expect(knownLabel(`${hashOf("quote").slice(0, 18)}${"00".repeat(24)}`)).toBeUndefined();
  });

  it("names a subname created straight in the registry; an unknown label stays encoded (simulated, Ethereum)", async () => {
    const owner = "0x00000000000000000000000000000000000b0b08";
    const unknown = hashOf("no-such-label-8f2e1c7a");
    const indexer = createTestIndexer();
    const newOwner = (parent: string, label: string, logIndex: number) => ({
      contract: "Registry", event: "NewOwner", block: { number: 10_000_000, timestamp: 1_590_000_000 }, logIndex,
      params: { node: parent ? namehash(parent) : `0x${"00".repeat(32)}`, label, owner },
    });
    await indexer.process({ chains: { 1: { simulate: [
      newOwner("", hashOf("eth"), 1),
      newOwner("eth", hashOf("earth"), 2),
      newOwner("earth.eth", hashOf("quote"), 3),
      newOwner("earth.eth", unknown, 4),
    ] as any } } });
    const quote = await indexer.Subgraph_domain.getOrThrow(namehash("quote.earth.eth"));
    expect([quote.name, quote.labelName]).toEqual(["quote.earth.eth", "quote"]);
    const other = await indexer.Subgraph_domain.getOrThrow(namehash("no-such-label-8f2e1c7a.earth.eth"));
    expect([other.name, other.labelName]).toEqual([`[${unknown.slice(2)}].earth.eth`, undefined]);
  });
});
