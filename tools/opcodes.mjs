// SPDX-License-Identifier: MIT
// The reachability walk of tools/checks.mjs's opcode lints and of the per-target bytes gate (Node built-ins only).
// The same rule as CodeScan on chain: push data is skipped; a halting opcode (STOP, JUMP, RETURN, REVERT, INVALID) ends
// reachability until the next JUMPDEST, so compiler data sections placed after INVALID (32-byte constants, the CBOR
// trailer) are not misread as code unless a JUMPDEST byte makes them reachable.

const HALTING = new Set([0x00, 0x56, 0xf3, 0xfd, 0xfe]);

/** Bytes from a forge artifact's `bytecode.object` / `deployedBytecode.object`; unlinked library placeholders
 *  (`__$…$__`, 40 hex characters) read as a zero address. */
export function codeBytes(object) {
  const hex = String(object ?? "").replace(/^0x/, "").replace(/__\$[0-9a-fA-F]{34}\$__/g, "0".repeat(40));
  return Buffer.from(hex, "hex");
}

/** Every reachable occurrence in `code` of an opcode in `opcodes` (numbers), as `{ op, pc }`. */
export function reachable(code, opcodes) {
  const wanted = new Set(opcodes);
  const found = [];
  let live = true;
  for (let pc = 0; pc < code.length; pc++) {
    const op = code[pc];
    if (op >= 0x60 && op <= 0x7f) { pc += op - 0x5f; continue; }
    if (op === 0x5b) { live = true; continue; }
    if (!live) continue;
    if (wanted.has(op)) found.push({ op, pc });
    if (HALTING.has(op)) live = false;
  }
  return found;
}

/** The opcodes a build target lacks, from compat/targets.json ("0x5c" strings), as numbers. */
export const missingOpcodes = (target) => target.missingOpcodes.map((h) => Number.parseInt(h, 16));
