import { describe, it, expect } from "vitest";
import { createTestIndexer } from "envio";
import { keccak256, namehash, toBytes } from "viem";
import { MAX_FOLLOWERS } from "../src/lib/followers";

// ENSv2 projection into the legacy subgraph_* tables, as the ENS subgraph does it
// (ens-subgraph 16846b1 src/ensv2Domain.ts, src/legacyGovernance.ts). Real mainnet blocks.

const process1 = (indexer: ReturnType<typeof createTestIndexer>, block: number) =>
  indexer.process({ chains: { 1: { startBlock: block, endBlock: block } } });

describe("a live ENSv2 name owns its legacy row", () => {
  // fairdata.eth: registered natively on ENSv2 at 26,286,908. At 26,303,889 a
  // Graveyard.clear() of its retired v1 record emits NewOwner(Graveyard) and
  // NewResolver(0x0) on the v1 registry.
  const node = "0x96b8f769ceeef765434ceac36769b2a5b3c0b9d6f89d8cdaaf2db2e0f8f416e8";

  it("takes holder, expiry and resolver from v2, and later v1 events do not overwrite them", async () => {
    const indexer = createTestIndexer();
    await process1(indexer, 26_286_908);
    const v2 = (await indexer.V2_domain.getWhere({ node: { _eq: node } }))[0]!;
    expect(v2.status).toBe("REGISTERED");
    const check = async () => {
      const legacy = await indexer.Subgraph_domain.getOrThrow(node);
      expect(legacy.owner_id).toBe(v2.owner);
      expect(legacy.registrant_id).toBe(v2.owner);
      expect(legacy.expiryDate).toBe(v2.expiry! + 2_419_200n); // .eth: v2 expiry plus the 28-day v2 grace period
      expect(legacy.resolver_id).toBe(v2.resolver ? `1-${v2.resolver}-${node}` : undefined);
      expect(legacy.isMigrated).toBe(true);
      expect(legacy.wrappedOwner_id).toBeUndefined();
      const registration = await indexer.Subgraph_registration.getOrThrow(node);
      expect(registration.registrant_id).toBe(v2.owner);
      expect(registration.expiryDate).toBe(v2.expiry);
    };
    await check();
    expect(v2.resolver).toBeDefined();
    await process1(indexer, 26_303_889);
    await check();
    // The v1 events are still recorded.
    const newResolver = (await indexer.Subgraph_new_resolver.getAll()).filter((e: any) => e.domain_id === node);
    expect(newResolver.length).toBeGreaterThan(0);
  }, 180_000);
});

describe("legacy expiry clamp for a never-expiring ENSv2 name", () => {
  // blumen-test.stauro.eth: stauro.eth registers and links a subregistry, which then
  // registers blumen-test with expiry 2^64 - 1, all in block 26,282,937.
  it("writes 253402300799 to the legacy row and keeps the raw value in v2_domain", async () => {
    const node = "0x016fcd5f379df3577c1934aecdcd423e05d0cce30bd33f8a602e29126139665f";
    const indexer = createTestIndexer();
    await process1(indexer, 26_282_937);
    const v2 = (await indexer.V2_domain.getWhere({ node: { _eq: node } }))[0]!;
    expect(v2.expiry).toBe(18446744073709551615n);
    const legacy = await indexer.Subgraph_domain.getOrThrow(node);
    expect(legacy.name).toBe("blumen-test.stauro.eth");
    expect(legacy.owner_id).toBe(v2.owner);
    expect(legacy.expiryDate).toBe(253402300799n);
  }, 180_000);
});

describe("a v2-only name gets a legacy row", () => {
  // blumen-test.stauro.eth never existed in ENSv1: no v1 event ever names its node.
  // The projection creates its subgraph_domain row under stauro.eth (26,282,937).
  it("creates the row with name, label, parent and holder", async () => {
    const node = "0x016fcd5f379df3577c1934aecdcd423e05d0cce30bd33f8a602e29126139665f";
    const indexer = createTestIndexer();
    await process1(indexer, 26_282_937);
    const v2 = (await indexer.V2_domain.getWhere({ node: { _eq: node } }))[0]!;
    const legacy = await indexer.Subgraph_domain.getOrThrow(node);
    const parentNode = (await indexer.V2_registry.getOrThrow(v2.registry_id)).node!;
    expect(legacy.labelName).toBe("blumen-test");
    expect(legacy.labelhash).toBe(v2.labelhash);
    expect(legacy.parent_id).toBe(parentNode);
    expect(legacy.owner_id).toBe(v2.owner);
    expect(legacy.registrant_id).toBe(v2.owner);
    expect(legacy.isMigrated).toBe(true);
    expect(await indexer.Subgraph_new_owner.getAll().then((rows: any[]) => rows.some((r) => r.domain_id === node))).toBe(false);
  }, 180_000);
});

describe("unregistering a v2 name retires its legacy row", () => {
  // guezito.eth links subregistry 0xffc84b3a at 26,285,227; taproot.guezito.eth is
  // registered there by 26,285,324 and unregistered at 26,285,329.
  it("applies the ENSv1 deletion convention and leaves the parent's count", async () => {
    const node = "0x130cdc8f227f19e601b1ff9ecb40fef7471012998efe9d3e06843db7a976816d";
    const indexer = createTestIndexer();
    await indexer.process({ chains: { 1: { startBlock: 26_285_227, endBlock: 26_285_324 } } });
    const live = await indexer.Subgraph_domain.getOrThrow(node);
    expect(live.owner_id).not.toBe("0x0000000000000000000000000000000000000000");
    const parentBefore = await indexer.Subgraph_domain.getOrThrow(live.parent_id!);
    await indexer.process({ chains: { 1: { startBlock: 26_285_325, endBlock: 26_285_329 } } });
    const retired = await indexer.Subgraph_domain.getOrThrow(node);
    expect(retired.owner_id).toBe("0x0000000000000000000000000000000000000000");
    expect(retired.registrant_id).toBeUndefined();
    expect(retired.resolver_id).toBeUndefined();
    expect(retired.expiryDate).toBeLessThan(live.expiryDate!);
    const parentAfter = await indexer.Subgraph_domain.getOrThrow(live.parent_id!);
    expect(parentAfter.subdomainCount).toBe(parentBefore.subdomainCount - 1);
    expect((await indexer.Legacy_projection.getOrThrow(`1-${node}`)).active).toBe(false);
  }, 300_000);
});

describe("unlinking a registry retires the names projected through it (Sepolia)", () => {
  // upbit.eth is registered at 11,860,371 and links registry 0xf6eb6874 at
  // 11,876,722; main.upbit.eth is registered
  // there at 11,876,727; the link is removed at 11,884,602, so the name no longer has a
  // path (src/ensv2Domain.ts retireProjectedDomain on unlink).
  it("retires the row at the old node", async () => {
    const node = "0xe7963b82bbfbfa98ea1ecf7ba3cc7799ad4cc837cf9bcc0431585e6ff09393aa";
    const indexer = createTestIndexer();
    await indexer.process({ chains: { 11155111: { startBlock: 11_860_371, endBlock: 11_860_371 } } });
    await indexer.process({ chains: { 11155111: { startBlock: 11_876_722, endBlock: 11_876_727 } } });
    const live = await indexer.Subgraph_domain.getOrThrow(node);
    expect(live.name).toBe("main.upbit.eth");
    expect(live.owner_id).not.toBe("0x0000000000000000000000000000000000000000");
    await indexer.process({ chains: { 11155111: { startBlock: 11_884_602, endBlock: 11_884_602 } } });
    const retired = await indexer.Subgraph_domain.getOrThrow(node);
    expect(retired.owner_id).toBe("0x0000000000000000000000000000000000000000");
    expect(retired.registrant_id).toBeUndefined();
    expect((await indexer.Legacy_projection.getOrThrow(`11155111-${node}`)).active).toBe(false);
  }, 300_000);
});

describe("ENSv2 resolver records in the legacy Resolver row", () => {
  // ens-subgraph 16846b1 src/ensv2ResolverProjection.ts: a live v2 name whose resolver is a
  // PermissionedResolver shows the linked record's addr, coin types, text keys and
  // contenthash on its legacy Resolver row, and the addr as Domain.resolvedAddress.
  it("snapshots the linked record when the name attaches the resolver (recallapp.eth, Ethereum)", async () => {
    // Resolver 0xaea93de6 links recallapp.eth and sets its ETH address at 26,356,729; the
    // name is registered on ENSv2 with that resolver at 26,356,735; the record's
    // contenthash is set at 26,356,751.
    const node = "0x769c5f27b94caaa153b857015cdc26ef77a2720dba182f9c74dffca397b0b550";
    const resolver = "0xaea93de6c4c91188b38a89bd5ff3c720ac9e8f72";
    const indexer = createTestIndexer();
    await indexer.process({ chains: { 1: { startBlock: 26_356_729, endBlock: 26_356_735 } } });
    let domain = await indexer.Subgraph_domain.getOrThrow(node);
    expect(domain.resolver_id).toBe(`1-${resolver}-${node}`);
    let row = await indexer.Subgraph_resolver.getOrThrow(`1-${resolver}-${node}`);
    expect(row.addr_id).toBe("0x2db5dcc40c3cffe92e718513d62d9bcbb945a503");
    expect(row.coinTypes).toEqual([60n]);
    expect(row.contentHash).toBeUndefined();
    expect(domain.resolvedAddress_id).toBe("0x2db5dcc40c3cffe92e718513d62d9bcbb945a503");
    // A later record event refreshes the row.
    await indexer.process({ chains: { 1: { startBlock: 26_356_751, endBlock: 26_356_751 } } });
    row = await indexer.Subgraph_resolver.getOrThrow(`1-${resolver}-${node}`);
    expect(row.contentHash).toBe("0xe40101fa011b20e002e9ab0bee50f874a8ee461fe053aca71c7e3be502b941d8933008e357f9e0");
    domain = await indexer.Subgraph_domain.getOrThrow(node);
    expect(domain.resolvedAddress_id).toBe("0x2db5dcc40c3cffe92e718513d62d9bcbb945a503");
  }, 300_000);

  it("follows later record changes, keeps cleared keys and clears on unlink (simulated, Sepolia)", async () => {
    const CHAIN = 11155111;
    const ETH_REGISTRY = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
    const resolver = "0x5900000000000000000000000000000000000e06";
    const owner = "0x00000000000000000000000000000000000b0b03";
    const holder = "0x00000000000000000000000000000000000a11ce";
    const label = "snapshotted";
    const node = namehash(`${label}.eth`);
    const tokenId = BigInt(keccak256(toBytes(label)));
    const dns = "0x0b736e617073686f7474656403657468" + "00";
    const at = (n: number, logIndex: number) => ({ block: { number: n, timestamp: 1_790_000_000 + n }, logIndex });
    const indexer = createTestIndexer();
    const run = (items: any[]) => indexer.process({ chains: { [CHAIN]: { simulate: items } } });
    await run([
      { contract: "V2Registry", event: "LabelRegistered", srcAddress: ETH_REGISTRY, ...at(12_000_500, 1),
        params: { tokenId, labelHash: keccak256(toBytes(label)), label, owner, expiry: 9_999_999_999n, sender: owner } },
      { contract: "V2Registry", event: "ResolverUpdated", srcAddress: ETH_REGISTRY, ...at(12_000_500, 2), params: { tokenId, resolver, sender: owner } },
      { contract: "V2Resolver", event: "Linked", srcAddress: resolver, ...at(12_000_501, 1), params: { recordId: 1n, node, name: dns } },
      { contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(12_000_501, 2), params: { recordId: 1n, coinType: 60n, addressBytes: holder } },
      { contract: "V2Resolver", event: "TextUpdated", srcAddress: resolver, ...at(12_000_501, 3), params: { recordId: 1n, keyHash: "avatar", key: "avatar", value: "x" } },
    ]);
    const id = `${CHAIN}-${resolver}-${node}`;
    let row = await indexer.Subgraph_resolver.getOrThrow(id);
    expect(row.addr_id).toBe(holder);
    expect(row.coinTypes).toEqual([60n]);
    expect(row.texts).toEqual(["avatar"]);
    expect((await indexer.Subgraph_domain.getOrThrow(node)).resolvedAddress_id).toBe(holder);
    // Clearing the address and the text keeps their keys, as the subgraph does.
    await run([
      { contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(12_000_502, 1), params: { recordId: 1n, coinType: 60n, addressBytes: "0x" } },
      { contract: "V2Resolver", event: "TextUpdated", srcAddress: resolver, ...at(12_000_502, 2), params: { recordId: 1n, keyHash: "avatar", key: "avatar", value: "" } },
    ]);
    row = await indexer.Subgraph_resolver.getOrThrow(id);
    expect(row.addr_id).toBeUndefined();
    expect(row.coinTypes).toEqual([60n]);
    expect(row.texts).toEqual(["avatar"]);
    expect((await indexer.Subgraph_domain.getOrThrow(node)).resolvedAddress_id).toBeUndefined();
    // Linking the name to record 0 unlinks it: the snapshot is cleared.
    await run([
      { contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(12_000_503, 1), params: { recordId: 1n, coinType: 60n, addressBytes: holder } },
      { contract: "V2Resolver", event: "Linked", srcAddress: resolver, ...at(12_000_503, 2), params: { recordId: 0n, node, name: dns } },
    ]);
    row = await indexer.Subgraph_resolver.getOrThrow(id);
    expect(row.addr_id).toBeUndefined();
    expect(row.coinTypes).toBeUndefined();
    expect(row.texts).toBeUndefined();
    expect((await indexer.Subgraph_domain.getOrThrow(node)).resolvedAddress_id).toBeUndefined();
  }, 120_000);

  it("falls back to the default EVM address and keeps a cleared contenthash as 0x (simulated, Sepolia)", async () => {
    // ens-subgraph v2.2.1: addr is the coin type 60 address, else the ENSIP-19 default EVM
    // address (coin type 2147483648); a set coin type 60 address wins. A cleared contenthash
    // stays "0x" on the record and in the projection.
    const CHAIN = 11155111;
    const ETH_REGISTRY = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
    const resolver = "0x5900000000000000000000000000000000000e07";
    const owner = "0x00000000000000000000000000000000000b0b04";
    const fallback = "0x00000000000000000000000000000000000de7a0";
    const eth = "0x00000000000000000000000000000000000e7e00";
    const label = "defaultevm";
    const node = namehash(`${label}.eth`);
    const tokenId = BigInt(keccak256(toBytes(label)));
    const dns = "0x0a64656661756c7465766d03657468" + "00";
    const at = (n: number, logIndex: number) => ({ block: { number: n, timestamp: 1_790_000_000 + n }, logIndex });
    const indexer = createTestIndexer();
    const run = (items: any[]) => indexer.process({ chains: { [CHAIN]: { simulate: items } } });
    await run([
      { contract: "V2Registry", event: "LabelRegistered", srcAddress: ETH_REGISTRY, ...at(12_000_600, 1),
        params: { tokenId, labelHash: keccak256(toBytes(label)), label, owner, expiry: 9_999_999_999n, sender: owner } },
      { contract: "V2Registry", event: "ResolverUpdated", srcAddress: ETH_REGISTRY, ...at(12_000_600, 2), params: { tokenId, resolver, sender: owner } },
      { contract: "V2Resolver", event: "Linked", srcAddress: resolver, ...at(12_000_601, 1), params: { recordId: 1n, node, name: dns } },
      { contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(12_000_601, 2), params: { recordId: 1n, coinType: 2147483648n, addressBytes: fallback } },
      { contract: "V2Resolver", event: "ContenthashUpdated", srcAddress: resolver, ...at(12_000_601, 3), params: { recordId: 1n, hash: "0xe301" } },
    ]);
    const id = `${CHAIN}-${resolver}-${node}`;
    let row = await indexer.Subgraph_resolver.getOrThrow(id);
    expect(row.addr_id).toBe(fallback);
    expect(row.coinTypes).toEqual([2147483648n]);
    expect((await indexer.Subgraph_domain.getOrThrow(node)).resolvedAddress_id).toBe(fallback);
    // A coin type 60 address overrides the default; clearing it brings the default back.
    await run([{ contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(12_000_602, 1), params: { recordId: 1n, coinType: 60n, addressBytes: eth } }]);
    expect((await indexer.Subgraph_resolver.getOrThrow(id)).addr_id).toBe(eth);
    await run([
      { contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(12_000_603, 1), params: { recordId: 1n, coinType: 60n, addressBytes: "0x" } },
      { contract: "V2Resolver", event: "ContenthashUpdated", srcAddress: resolver, ...at(12_000_603, 2), params: { recordId: 1n, hash: "0x" } },
    ]);
    row = await indexer.Subgraph_resolver.getOrThrow(id);
    expect(row.addr_id).toBe(fallback);
    expect(row.contentHash).toBe("0x");
    expect((await indexer.Subgraph_domain.getOrThrow(node)).resolvedAddress_id).toBe(fallback);
  }, 120_000);

  it("answers a name without its own record from the resolver's default record (simulated, Sepolia)", async () => {
    // ens-subgraph v2.3.3/v2.3.4: a PermissionedResolver answers for a node without its own
    // record from the record linked to the root node, also when the node was unlinked to
    // record 0. A change to the default record reaches every such name; a name with its own
    // record, or on another resolver, is untouched.
    const CHAIN = 11155111;
    const ETH_REGISTRY = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
    const resolver = "0x5900000000000000000000000000000000000e08";
    const other = "0x5900000000000000000000000000000000000e09";
    const owner = "0x00000000000000000000000000000000000b0b05";
    const a = "0x00000000000000000000000000000000000000a1";
    const b = "0x00000000000000000000000000000000000000b2";
    const mine = "0x00000000000000000000000000000000000000c3";
    const ROOT = `0x${"00".repeat(32)}`;
    const names = ["plainname", "ownrecord", "movedaway"];
    const node = (l: string) => namehash(`${l}.eth`);
    const dns = (l: string) => `0x${l.length.toString(16).padStart(2, "0")}${Buffer.from(l).toString("hex")}03657468` + "00";
    const at = (n: number, logIndex: number) => ({ block: { number: n, timestamp: 1_790_000_000 + n }, logIndex });
    const indexer = createTestIndexer();
    const run = (items: any[]) => indexer.process({ chains: { [CHAIN]: { simulate: items } } });
    const addr = async (l: string) => (await indexer.Subgraph_domain.getOrThrow(node(l))).resolvedAddress_id;
    const row = (l: string, r = resolver) => indexer.Subgraph_resolver.getOrThrow(`${CHAIN}-${r}-${node(l)}`);
    // Every name selects the resolver before it has a default record.
    await run(names.flatMap((l, i) => [
      { contract: "V2Registry", event: "LabelRegistered", srcAddress: ETH_REGISTRY, ...at(12_000_700, 2 * i + 1),
        params: { tokenId: BigInt(keccak256(toBytes(l))), labelHash: keccak256(toBytes(l)), label: l, owner, expiry: 9_999_999_999n, sender: owner } },
      { contract: "V2Registry", event: "ResolverUpdated", srcAddress: ETH_REGISTRY, ...at(12_000_700, 2 * i + 2),
        params: { tokenId: BigInt(keccak256(toBytes(l))), resolver, sender: owner } },
    ]));
    expect(await addr("plainname")).toBeUndefined();
    // ownrecord gets a record of its own; then the default record is linked and set.
    await run([
      { contract: "V2Resolver", event: "Linked", srcAddress: resolver, ...at(12_000_701, 1), params: { recordId: 2n, node: node("ownrecord"), name: dns("ownrecord") } },
      { contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(12_000_701, 2), params: { recordId: 2n, coinType: 60n, addressBytes: mine } },
      { contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(12_000_702, 1), params: { recordId: 1n, coinType: 60n, addressBytes: a } },
      { contract: "V2Resolver", event: "TextUpdated", srcAddress: resolver, ...at(12_000_702, 2), params: { recordId: 1n, keyHash: "avatar", key: "avatar", value: "x" } },
      { contract: "V2Resolver", event: "Linked", srcAddress: resolver, ...at(12_000_702, 3), params: { recordId: 1n, node: ROOT, name: "0x00" } },
    ]);
    expect(await addr("plainname")).toBe(a);
    expect((await row("plainname")).texts).toEqual(["avatar"]);
    expect(await addr("movedaway")).toBe(a);
    expect(await addr("ownrecord")).toBe(mine);
    // movedaway switches resolver; a change to the default reaches only plainname.
    await run([
      { contract: "V2Registry", event: "ResolverUpdated", srcAddress: ETH_REGISTRY, ...at(12_000_703, 1),
        params: { tokenId: BigInt(keccak256(toBytes("movedaway"))), resolver: other, sender: owner } },
      { contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(12_000_703, 2), params: { recordId: 1n, coinType: 60n, addressBytes: b } },
    ]);
    expect(await addr("plainname")).toBe(b);
    expect(await addr("ownrecord")).toBe(mine);
    expect(await addr("movedaway")).toBeUndefined();
    expect((await row("movedaway")).addr_id).toBe(a); // the old resolver's row is left as it was
    // Unlinking ownrecord to record 0 falls back to the default.
    await run([{ contract: "V2Resolver", event: "Linked", srcAddress: resolver, ...at(12_000_704, 1), params: { recordId: 0n, node: node("ownrecord"), name: dns("ownrecord") } }]);
    expect(await addr("ownrecord")).toBe(b);
    // Unlinking the default empties the names that relied on it.
    await run([{ contract: "V2Resolver", event: "Linked", srcAddress: resolver, ...at(12_000_705, 1), params: { recordId: 0n, node: ROOT, name: "0x00" } }]);
    expect(await addr("plainname")).toBeUndefined();
    expect(await addr("ownrecord")).toBeUndefined();
    expect((await row("plainname")).texts).toBeUndefined();
  }, 120_000);

  it("copies a record to its first 100 names only, and an update costs no more than that (simulated, Sepolia)", async () => {
    const CHAIN = 11155111;
    const ETH_REGISTRY = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
    const resolver = "0x5900000000000000000000000000000000000e0a";
    const owner = "0x00000000000000000000000000000000000b0b06";
    const a = "0x00000000000000000000000000000000000000a1";
    const b = "0x00000000000000000000000000000000000000b2";
    const labels = Array.from({ length: MAX_FOLLOWERS + 5 }, (_, i) => `name${i}`);
    const at = (n: number, logIndex: number) => ({ block: { number: n, timestamp: 1_790_000_000 + n }, logIndex });
    const set = (n: number, value: string) => ({ contract: "V2Resolver", event: "AddressUpdated", srcAddress: resolver, ...at(n, 1), params: { recordId: 1n, coinType: 60n, addressBytes: value } });
    const indexer = createTestIndexer();
    const run = (items: any[]) => indexer.process({ chains: { [CHAIN]: { simulate: items } } });
    const addr = async (l: string) => (await indexer.Subgraph_domain.getOrThrow(namehash(`${l}.eth`))).resolvedAddress_id;
    await run([
      set(12_000_800, a),
      ...labels.flatMap((l, i) => {
        const tokenId = BigInt(keccak256(toBytes(l)));
        return [
          { contract: "V2Registry", event: "LabelRegistered", srcAddress: ETH_REGISTRY, ...at(12_000_801, 3 * i + 1),
            params: { tokenId, labelHash: keccak256(toBytes(l)), label: l, owner, expiry: 9_999_999_999n, sender: owner } },
          { contract: "V2Registry", event: "ResolverUpdated", srcAddress: ETH_REGISTRY, ...at(12_000_801, 3 * i + 2), params: { tokenId, resolver, sender: owner } },
          { contract: "V2Resolver", event: "Linked", srcAddress: resolver, ...at(12_000_801, 3 * i + 3), params: { recordId: 1n, node: namehash(`${l}.eth`), name: "0x00" } },
        ];
      }),
    ]);
    expect(await addr("name0")).toBe(a);
    expect(await addr(labels[MAX_FOLLOWERS - 1]!)).toBe(a);
    // Past the limit a name has no copy, so it can never show an old one.
    expect(await addr(labels[MAX_FOLLOWERS]!)).toBeUndefined();
    await run([set(12_000_802, b)]);
    expect(await addr("name0")).toBe(b);
    expect(await addr(labels[MAX_FOLLOWERS - 1]!)).toBe(b);
    expect(await addr(labels[MAX_FOLLOWERS]!)).toBeUndefined();
    const changes = await indexer.Name_event.getWhere({ blockNumber: { _eq: 12_000_802 } });
    expect(changes.length).toBe(MAX_FOLLOWERS);
  }, 120_000);
});
