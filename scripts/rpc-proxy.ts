// Soroban RPC proxy with a fault switch, to prove the service survives an RPC outage.
//   POST /            forwarded to the real RPC (or failed, depending on mode)
//   GET  /__fault/up | /__fault/down | /__fault/slow | /__fault/hang (accepts, never answers)
// Usage: npm run rpc-proxy   then start the API with RPC_URL=http://localhost:8099
import http from "node:http";

export type Mode = "up" | "down" | "slow" | "hang";

export function startRpcProxy(port = 8099, upstream = "https://soroban-testnet.stellar.org") {
  let mode: Mode = "up";
  let forwarded = 0;
  let refused = 0;
  const server = http.createServer(async (req, res) => {
    const m = /^\/__fault\/(up|down|slow|hang)/.exec(req.url ?? "");
    if (m) {
      mode = m[1] as Mode;
      res.end(JSON.stringify({ mode, forwarded, refused }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (mode === "down") {
      refused++;
      res.statusCode = 503;
      res.end("rpc-proxy: simulated outage");
      return;
    }
    if (mode === "hang") {
      refused++;
      return; // keep the socket open and never answer: what a stuck load balancer looks like
    }
    if (mode === "slow") await new Promise((r) => setTimeout(r, 4_000));
    try {
      const r = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: Buffer.concat(chunks) });
      forwarded++;
      res.statusCode = r.status;
      res.setHeader("content-type", "application/json");
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (err) {
      res.statusCode = 502;
      res.end(`rpc-proxy upstream error: ${(err as Error).message}`);
    }
  });
  server.listen(port);
  return {
    url: `http://localhost:${port}`,
    set: (m: Mode) => (mode = m),
    stats: () => ({ mode, forwarded, refused }),
    close: () => server.close(),
  };
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("rpc-proxy.ts")) {
  const p = startRpcProxy(Number(process.env.RPC_PROXY_PORT ?? 8099));
  console.log(`rpc-proxy on ${p.url} → soroban testnet. Toggle: curl ${p.url}/__fault/down | /__fault/up | /__fault/slow | /__fault/hang`);
}
