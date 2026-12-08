import { describe, it, expect } from "vitest";
import { createTestIndexer } from "envio";
import { ROOT_NODE, ETH_NODE } from "../src/lib/helpers";

// ─── NameWrapper Tests ──────────────────────────────────────────────────────
// Tests for NameWrapper event handlers using real on-chain data.
// Block 18,965,734 is the "kitchen sink" — a single transaction that exercises
// NameWrapper (NameWrapped, TransferSingle), WrappedController (NameRegistered),
// Registry (NewOwner), Resolver (AddrChanged, TextChanged), and BaseRegistrar.

describe("NameWrapper", () => {
  // ─── NameWrapped + TransferSingle ─────────────────────────────────────

  describe("NameWrapped + TransferSingle (block 18,965,734)", () => {
    it("creates WrappedDomain with owner, fuses, and expiry", async () => {
      const indexer = createTestIndexer();

      // Initialize root
      await indexer.process({
        chains: {
          1: { startBlock: 3_327_417, endBlock: 3_327_417 },
        },
      });

      // Block 18,965,734 — "mergendise.eth" wrapped registration
      const result = await indexer.process({
        chains: {
          1: { startBlock: 18_965_734, endBlock: 18_965_734 },
        },
      });

      expect(result.changes.length).toBeGreaterThan(0);

      // Check WrappedDomain entities were created
      const wrappedDomains = result.changes.flatMap(
        (c) => c.Subgraph_wrapped_domain?.sets ?? [],
      );
      expect(wrappedDomains.length).toBeGreaterThan(0);

      for (const wd of wrappedDomains) {
        expect(wd.id).toBeDefined();
        expect(wd.domain_id).toBeDefined();
        expect(wd.owner_id).toBeDefined();
        expect(wd.fuses).toBeDefined();
        expect(typeof wd.fuses).toBe("number");
        expect(wd.expiryDate).toBeDefined();
        expect(wd.isActive).toBe(true);
      }
    }, 120_000);

    it("logs NameWrapped entities", async () => {
      const indexer = createTestIndexer();

      await indexer.process({
        chains: {
          1: { startBlock: 3_327_417, endBlock: 3_327_417 },
        },
      });

      const result = await indexer.process({
        chains: {
          1: { startBlock: 18_965_734, endBlock: 18_965_734 },
        },
      });

      const wrappedEvents = result.changes.flatMap(
        (c) => c.Subgraph_name_wrapped?.sets ?? [],
      );
      expect(wrappedEvents.length).toBeGreaterThan(0);

      for (const evt of wrappedEvents) {
        expect(evt.id).toBeDefined();
        expect(evt.domain_id).toBeDefined();
        expect(evt.owner_id).toBeDefined();
        expect(evt.fuses).toBeDefined();
        expect(evt.expiryDate).toBeDefined();
        expect(evt.transactionID).toBeDefined();
      }
    }, 120_000);

    it("logs WrappedTransfer events from TransferSingle", async () => {
      const indexer = createTestIndexer();

      await indexer.process({
        chains: {
          1: { startBlock: 3_327_417, endBlock: 3_327_417 },
        },
      });

      const result = await indexer.process({
        chains: {
          1: { startBlock: 18_965_734, endBlock: 18_965_734 },
        },
      });

      const transfers = result.changes.flatMap(
        (c) => c.Subgraph_wrapped_transfer?.sets ?? [],
      );
      expect(transfers.length).toBeGreaterThan(0);

      for (const t of transfers) {
        expect(t.id).toBeDefined();
        expect(t.domain_id).toBeDefined();
        expect(t.owner_id).toBeDefined();
        expect(t.transactionID).toBeDefined();
      }
    }, 120_000);

    it("sets wrappedOwner_id on the Domain entity", async () => {
      const indexer = createTestIndexer();

      await indexer.process({
        chains: {
          1: { startBlock: 3_327_417, endBlock: 3_330_000 },
        },
      });

      // Process block 18,965,734 — NameWrapped sets wrappedOwner_id on Domain
      const result = await indexer.process({
        chains: {
          1: { startBlock: 18_965_734, endBlock: 18_965_734 },
        },
      });

      // Check domains that have wrappedOwner set in the changes
      const domains = result.changes.flatMap((c) => c.Subgraph_domain?.sets ?? []);
      const domainsWithWrappedOwner = domains.filter(
        (d) => d.wrappedOwner_id !== undefined,
      );

      expect(domainsWithWrappedOwner.length).toBeGreaterThan(0);
      for (const d of domainsWithWrappedOwner) {
        expect(d.wrappedOwner_id).toBeTruthy();
      }
    }, 120_000);
  });

  // ─── FusesSet ─────────────────────────────────────────────────────────

  describe("FusesSet", () => {
    it("logs FusesSet entities", async () => {
      const indexer = createTestIndexer();

      await indexer.process({
        chains: {
          1: { startBlock: 3_327_417, endBlock: 3_327_417 },
        },
      });

      // Block 17,001,944 — first NameWrapper FusesSet event
      const result = await indexer.process({
        chains: {
          1: { startBlock: 17_001_944, endBlock: 17_001_944 },
        },
      });

      const fusesEvents = result.changes.flatMap(
        (c) => c.Subgraph_fuses_set?.sets ?? [],
      );

      expect(fusesEvents.length).toBeGreaterThan(0);
      for (const evt of fusesEvents) {
        expect(evt.id).toBeDefined();
        expect(evt.domain_id).toBeDefined();
        expect(evt.fuses).toBeDefined();
        expect(typeof evt.fuses).toBe("number");
      }
    }, 120_000);
  });

  // ─── ExpiryExtended ───────────────────────────────────────────────────

  describe("ExpiryExtended", () => {
    it("logs ExpiryExtended entities", async () => {
      const indexer = createTestIndexer();

      await indexer.process({
        chains: {
          1: { startBlock: 3_327_417, endBlock: 3_327_417 },
        },
      });

      // Block 17,002,313 — NameWrapper ExpiryExtended event
      const result = await indexer.process({
        chains: {
          1: { startBlock: 17_002_313, endBlock: 17_002_313 },
        },
      });

      const expiryEvents = result.changes.flatMap(
        (c) => c.Subgraph_expiry_extended?.sets ?? [],
      );

      expect(expiryEvents.length).toBeGreaterThan(0);
      for (const evt of expiryEvents) {
        expect(evt.id).toBeDefined();
        expect(evt.domain_id).toBeDefined();
        expect(evt.expiryDate).toBeDefined();
      }
    }, 120_000);
  });

  // ─── Kitchen sink: block 18,965,734 snapshot ──────────────────────────

  describe("Kitchen sink — block 18,965,734 covers multiple event types", () => {
    it("processes NameWrapper + BaseRegistrar + Controller + Registry + Resolver events in one block", async () => {
      const indexer = createTestIndexer();

      // Initialize root
      await indexer.process({
        chains: {
          1: { startBlock: 3_327_417, endBlock: 3_327_417 },
        },
      });

      // This single block exercises nearly all event types
      const result = await indexer.process({
        chains: {
          1: { startBlock: 18_965_734, endBlock: 18_965_734 },
        },
      });

      // Collect all entity types that had changes
      const entityTypes = new Set<string>();
      for (const change of result.changes) {
        for (const key of Object.keys(change)) {
          const val = (change as any)[key];
          if (val && typeof val === "object" && "sets" in val) {
            entityTypes.add(key);
          }
        }
      }

      // This block should produce changes across multiple entity types
      // Expected: Domain, Account, Registration, WrappedDomain, NewOwner,
      //           NameRegistered, WrappedTransfer, NameWrapped, etc.
      expect(entityTypes.size).toBeGreaterThanOrEqual(4);
    }, 120_000);
  });

  // ─── Labels that look like hex ────────────────────────────────────────
  // namehashFromLabels hashed a label such as "0xc816" as the bytes c8 16, so the
  // decoded name did not hash back to the node and was dropped (3,966 NameWrapped
  // events on mainnet). 0xc816.eth: created at 17,024,817, wrapped at 17,024,837.

  describe("NameWrapped for a label that looks like hex (0xc816.eth)", () => {
    it("stores the wrapped name", async () => {
      const node = "0x90ac842b964c8d4b7b52bc9a259974a9d459b39b0a061334ee9c9820971b314c";
      const indexer = createTestIndexer();
      await indexer.process({ chains: { 1: { startBlock: 17_024_817, endBlock: 17_024_837 } } });
      const wrapped = await indexer.Subgraph_wrapped_domain.getOrThrow(node);
      expect(wrapped.name).toBe("0xc816.eth");
    }, 120_000);
  });

  // ─── A name that leaves the NameWrapper through the registry ──────────
  // Subname 0xb10131…: created at 17,104,381, wrapped at 17,104,407, then its parent
  // set its registry owner to 0x0 at 17,104,765 with no NameUnwrapped event. The
  // wrapped state goes with it (ens-subgraph src/ensRegistry.ts
  // detachWrappedStateIfLeftWrapper).
  describe("registry owner change of a wrapped name", () => {
    it("drops the wrapped state", async () => {
      const node = "0xb10131a0bafc8ecb8ad29d7f19d8b2a5cc7e9071358d361fa29bfc3a6dc79477";
      const indexer = createTestIndexer();
      for (const b of [17_104_381, 17_104_392, 17_104_407]) {
        await indexer.process({ chains: { 1: { startBlock: b, endBlock: b } } });
      }
      expect((await indexer.Subgraph_domain.getOrThrow(node)).wrappedOwner_id).toBeDefined();
      await indexer.process({ chains: { 1: { startBlock: 17_104_765, endBlock: 17_104_765 } } });
      const domain = await indexer.Subgraph_domain.getOrThrow(node);
      expect(domain.wrappedOwner_id).toBeUndefined();
      expect(await indexer.Subgraph_wrapped_domain.get(node)).toBeUndefined();
    }, 180_000);
  });

  // ─── A detached token's transfer does not revive the wrapped state ────
  // 0x62ec8057…: wrapped at 17,912,355; its registry owner moved away from the
  // NameWrapper at 19,056,505 (no NameUnwrapped); the now-detached ERC-1155 token was
  // transferred at 19,194,627 (ens-subgraph src/nameWrapper.ts).
  describe("transfer of a detached wrapped token", () => {
    it("keeps the name unwrapped", async () => {
      const node = "0x62ec80577ad6c3358efd26d66326adedf5082e0b8df9a09bdcd695cab28f254f";
      const indexer = createTestIndexer();
      await indexer.process({ chains: { 1: { startBlock: 17_912_355, endBlock: 17_912_355 } } });
      expect((await indexer.Subgraph_domain.getOrThrow(node)).wrappedOwner_id).toBeDefined();
      await indexer.process({ chains: { 1: { startBlock: 19_056_505, endBlock: 19_056_505 } } });
      expect((await indexer.Subgraph_domain.getOrThrow(node)).wrappedOwner_id).toBeUndefined();
      await indexer.process({ chains: { 1: { startBlock: 19_194_627, endBlock: 19_194_627 } } });
      const domain = await indexer.Subgraph_domain.getOrThrow(node);
      expect(domain.wrappedOwner_id).toBeUndefined();
      expect(await indexer.Subgraph_wrapped_domain.get(node)).toBeUndefined();
      const transfers = (await indexer.Subgraph_wrapped_transfer.getAll()).filter((t: any) => t.domain_id === node && t.blockNumber === 19_194_627);
      expect(transfers.length).toBe(1);
    }, 180_000);
  });
});

describe("names healed from NameWrapped", () => {
  // eth.ski is created at 17,454,162 under the TLD ski, whose label no event carries. The
  // label table knows it, so the test puts back the name an unknown label would give,
  // eth.[labelhash(ski)]. It is wrapped at 17,454,165 with the full DNS name
  // eth.ski, whose labels hash to the node. The known label "eth" must not stop the heal.
  it("takes the wrapped name when the current one has hashed labels (eth.ski)", async () => {
    const node = "0xb51f94804f1ef06f7decc715e1efc18e3b1dc6e5d2a2d6de5e5499e9212dfefd";
    const indexer = createTestIndexer();
    await indexer.process({ chains: { 1: { startBlock: 17_454_162, endBlock: 17_454_162 } } });
    const created = await indexer.Subgraph_domain.getOrThrow(node);
    expect(created.name).toBe("eth.ski");
    indexer.Subgraph_domain.set({ ...created, name: `eth.[${created.parent_id!.slice(2)}]` });
    await indexer.process({ chains: { 1: { startBlock: 17_454_165, endBlock: 17_454_165 } } });
    const domain = await indexer.Subgraph_domain.getOrThrow(node);
    expect(domain.name).toBe("eth.ski");
    expect(domain.labelName).toBe("eth");
  }, 180_000);
});
