// Text of labels that no event carries. A registry event holds only a label's hash, so a
// subname created straight in the registry would read [labelhash].parent. The ENS subgraph
// looks such hashes up in graph-node's public label table (ens.nameByHash). labels.bin
// is the part of that table that ENS names use, built by scripts/build-labels.mjs.
//
// Not compressed: Envio Cloud leaves archives (.gz, .zip) out of the build.
//
// Layout: count (u32 BE); the first 8 bytes of each labelhash, sorted; the
// byte length of each label (u8); the labels. A hit is hashed and compared in full, so a
// wrong entry can only miss, never name a label wrongly.
import { readFileSync } from "node:fs";
import { keccak256 } from "viem";
import { KNOWN_LABELS, isInterpretableLabel } from "./helpers";

type Table = { prefixes: BigUint64Array; offsets: Uint32Array; labels: Buffer };
let table: Table | undefined;

function load(): Table {
  const data = readFileSync(new URL("./labels.bin", import.meta.url));
  const count = data.readUInt32BE(0);
  const prefixes = new BigUint64Array(count);
  const offsets = new Uint32Array(count + 1);
  const lengths = 4 + count * 8;
  for (let i = 0; i < count; i++) {
    prefixes[i] = data.readBigUInt64BE(4 + i * 8);
    offsets[i + 1] = offsets[i]! + data[lengths + i]!;
  }
  // Copied, so the file buffer can be freed.
  return { prefixes, offsets, labels: Buffer.from(data.subarray(lengths + count)) };
}

/** The text of a label, if it is known and can be part of a name. */
export function knownLabel(labelHash: string): string | undefined {
  const hash = labelHash.toLowerCase();
  const constant = KNOWN_LABELS[hash];
  if (constant) return constant;
  const { prefixes, offsets, labels } = (table ??= load());
  const prefix = BigInt(hash.slice(0, 18));
  let lo = 0;
  let hi = prefixes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefixes[mid]! < prefix) lo = mid + 1;
    else hi = mid;
  }
  if (prefixes[lo] !== prefix) return undefined;
  const bytes = labels.subarray(offsets[lo]!, offsets[lo + 1]!);
  if (keccak256(bytes) !== hash) return undefined;
  const label = bytes.toString("utf8");
  return isInterpretableLabel(label) ? label : undefined;
}
