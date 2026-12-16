// SPDX-License-Identifier: MIT
// Another valid declaration signature by the public fixture key: canonical, for the same Type id, and not the bytes the
// release holds. Signing is deterministic by default, and viem's switch for other randomness (setSignEntropy) is
// process-wide and cannot be turned off again, so it is set in a child process only.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The fixture key's other signatures of `typeIds`, in order. */
export const otherSignatures = (typeIds) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), ...typeIds], { encoding: "utf8" }));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { setSignEntropy } = await import("viem/accounts");
  const { FIXTURE_KEY, declare } = await import("../deploy-plan.mjs");
  setSignEntropy(`0x${"07".repeat(32)}`);
  const out = [];
  for (const id of process.argv.slice(2)) out.push(await declare(id, FIXTURE_KEY));
  process.stdout.write(JSON.stringify(out));
}
