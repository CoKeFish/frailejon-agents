// Connects to the MCP server like an agent would, prints its tools, then prints them again
// every time the server announces tools/list_changed (e.g. after `ctg upgrade`).
// Usage: npm run mcp:watch [-- <seconds>]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

const seconds = Number(process.argv[2] ?? "600");
const t = () => new Date().toISOString().slice(11, 19);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["node_modules/tsx/dist/cli.mjs", "src/mcp/main.ts"],
  env: { ...process.env } as Record<string, string>,
  stderr: "inherit",
});
const client = new Client({ name: "mcp-watch", version: "0.1.0" });
await client.connect(transport);

async function show(why: string) {
  const { tools } = await client.listTools();
  const contractTools = tools.filter((x) => x.name.includes("__")).map((x) => x.name);
  console.log(`${t()} [${why}] ${tools.length} tools; contract tools: ${contractTools.join(", ")}`);
  const version = await client.callTool({ name: "sla_escrow__version", arguments: {} });
  console.log(`${t()}   sla_escrow__version → ${JSON.parse((version.content as { text: string }[])[0].text).result}`);
}

client.setNotificationHandler(ToolListChangedNotificationSchema, async () => show("tools/list_changed"));
await show("connected");
setTimeout(async () => {
  await client.close();
  process.exit(0);
}, seconds * 1000);
