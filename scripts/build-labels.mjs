// Builds src/lib/labels.bin.gz: the labels of graph-node's public label table that ENS
// names use (layout in src/lib/labels.ts). Run it now and then to pick up labels first
// used since the last build; the new names show after a resync.
//
//   curl -O https://storage.googleapis.com/ens-files/ens_names.sql.gz   # 6.4 GB, MIT (graphprotocol/ens-rainbow)
//   ENVIO_API_TOKEN=... node scripts/build-labels.mjs hashes hashes.txt
//   gunzip -c ens_names.sql.gz | node scripts/build-labels.mjs build hashes.txt src/lib/labels.bin.gz
import fs from "node:fs";
import readline from "node:readline";
import { gzipSync } from "node:zlib";
import { keccak256, namehash } from "viem";

const [, , command, hashFile, outFile] = process.argv;
if (command === "hashes") await collectHashes();
else if (command === "build") await build();
else throw new Error("usage: build-labels.mjs hashes <file> | build <file> <out>");

// The label hash of every NewOwner event, from HyperSync. Left out: reverse nodes (the
// labels are addresses), and names directly under base.eth and linea.eth (their
// registration events carry the text).
async function collectHashes() {
  const NEW_OWNER = "0xce0457fe73731f824cc272376169235128c118b49d344817417c6d108d155e82";
  const SKIP = new Set(["addr.reverse", "80002105.reverse", "8000e708.reverse", "base.eth", "linea.eth"].map((name) => namehash(name)));
  const REGISTRIES = {
    1: [3327417, ["0x314159265dd8dbb310642f98f50c066173c1259b", "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e"]],
    10: [110393959, ["0xbb7b805b257d7c76ca9435b3ffe780355e4c4b17"]],
    8453: [17522624, ["0xb94704422c2a1e396835a571837aa5ae53285a95", "0xbb7b805b257d7c76ca9435b3ffe780355e4c4b17"]],
    59144: [6682888, ["0x50130b669b28c339991d8676fa73cf122a121267"]],
  };
  const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.ENVIO_API_TOKEN}` };
  const query = async (chain, body) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(`https://${chain}.hypersync.xyz/query`, { method: "POST", headers, body: JSON.stringify(body) });
        if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
        return await res.json();
      } catch (error) {
        if (attempt === 20) throw error;
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  };
  const hashes = new Set();
  for (const [chain, [start, address]] of Object.entries(REGISTRIES)) {
    if (process.argv[4] && process.argv[4] !== chain) continue; // optional: one chain only
    const { height } = await (await fetch(`https://${chain}.hypersync.xyz/height`, { headers })).json();
    const step = Math.ceil((height - start) / 60);
    const ranges = Array.from({ length: 60 }, (_, i) => [start + i * step, Math.min(height, start + (i + 1) * step)]);
    const worker = async () => {
      for (let range = ranges.shift(); range; range = ranges.shift()) {
        let [from, to] = range;
        while (from < to) {
          const res = await query(chain, { from_block: from, to_block: to, logs: [{ address, topics: [[NEW_OWNER]] }], field_selection: { log: ["topic1", "topic2"] } });
          for (const { logs } of res.data) for (const log of logs ?? []) if (!SKIP.has(log.topic1)) hashes.add(log.topic2);
          if (res.next_block <= from) throw new Error(`no progress at block ${from}`);
          from = res.next_block;
        }
      }
    };
    await Promise.all(Array.from({ length: 12 }, worker));
    console.log(`chain ${chain}: ${hashes.size} labels so far`);
  }
  fs.writeFileSync(hashFile, [...hashes].join("\n") + "\n");
}

async function build() {
  // Hashes are kept as their first 8 bytes in a sorted array: millions of strings do not fit.
  const list = [];
  for await (const line of readline.createInterface({ input: fs.createReadStream(hashFile) })) list.push(BigInt(line.slice(0, 18)));
  const wanted = BigUint64Array.from(list).sort();
  const isWanted = (prefix) => {
    let lo = 0;
    let hi = wanted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (wanted[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    return wanted[lo] === prefix;
  };
  // Rows of the dump's COPY block: "<hash>\t<label>", with COPY's backslash escapes.
  const unescape = (s) => s.replace(/\\(.)/g, (_, c) => ({ b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" })[c] ?? c);
  const found = new Map();
  let rows = 0;
  let bad = 0;
  let rest = "";
  const read = (line) => {
    if (line.charCodeAt(66) !== 9 || !line.startsWith("0x")) return;
    rows++;
    const prefix = BigInt(line.slice(0, 18));
    if (!isWanted(prefix)) return;
    const label = Buffer.from(unescape(line.slice(67)), "utf8");
    if (label.length === 0 || label.length > 255 || keccak256(label) !== line.slice(0, 66)) bad++;
    else if (!/[.\[\]\0]/.test(label.toString("utf8"))) found.set(prefix, label);
  };
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) read(line);
  }
  read(rest);
  const prefixes = BigUint64Array.from(found.keys()).sort();
  const labels = Array.from(prefixes, (prefix) => found.get(prefix));
  const head = Buffer.alloc(4 + prefixes.length * 8);
  head.writeUInt32BE(prefixes.length);
  prefixes.forEach((prefix, i) => head.writeBigUInt64BE(prefix, 4 + i * 8));
  const data = Buffer.concat([head, Buffer.from(labels.map((label) => label.length)), ...labels]);
  fs.writeFileSync(outFile, gzipSync(data, { level: 9 }));
  console.log({ wanted: wanted.length, rows, found: labels.length, hashMismatch: bad, bytes: fs.statSync(outFile).size });
}
