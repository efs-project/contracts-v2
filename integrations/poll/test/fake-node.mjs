// SPDX-License-Identifier: MIT
import { createServer } from "node:http";

export const hex = (n) => `0x${n.toString(16)}`;
export const blockHash = (n) => `0x${n.toString(16).padStart(64, "0")}`;
export function block(tag, head, final = head) {
  const n = tag === "latest" ? head : tag === "finalized" ? final : Number(tag);
  return { number: hex(n), hash: blockHash(n) };
}

/** Serve singles and batches. Each request in a batch can inspect the others, including the head or pin witness. */
export async function fakeNode(methods) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    const batch = Array.isArray(data) ? data : [data];
    const replies = batch.map(({ id, method, params }) => {
      const reply = { jsonrpc: "2.0", id };
      try {
        const answer = methods(method, params, batch)[method];
        return answer ? { ...reply, result: answer() } : { ...reply, error: { code: -32601, message: `no ${method}` } };
      } catch (e) {
        return { ...reply, error: { code: -32602, message: e.message } };
      }
    });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(Array.isArray(data) ? replies : replies[0]));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
