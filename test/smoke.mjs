import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const suppliedRoot = process.argv[2];
const temporaryRoot = suppliedRoot ? null : await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-test-"));
const root = suppliedRoot ?? temporaryRoot;

if (temporaryRoot) {
  await fs.mkdir(path.join(root, "notes"));
  await fs.writeFile(path.join(root, "notes", "sample.md"), "# Sample\n\nCodex test fixture.\n", "utf8");
  await fs.writeFile(path.join(root, "ignored.txt"), "not markdown\n", "utf8");
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [new URL("../src/server.mjs", import.meta.url).pathname.replace(/^\/(.:)/, "$1"), root]
});
const client = new Client({ name: "obsidian-readonly-smoke", version: "1.0.0" });

try {
  await client.connect(transport);
  const tools = await client.listTools();
  const names = tools.tools.map((tool) => tool.name).sort();
  const expected = ["get_file_info", "list_directory", "read_markdown", "search_markdown"];
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected tools: ${names.join(", ")}`);
  }
  const listing = await client.callTool({ name: "list_directory", arguments: { path: "." } });
  if (listing.isError) throw new Error("Root listing failed");
  const read = await client.callTool({
    name: "read_markdown",
    arguments: { path: suppliedRoot ? "00-系统入口\\00-Codex启动协议.md" : "notes/sample.md" }
  });
  if (read.isError || !read.content?.[0]?.text) throw new Error("Markdown read failed");
  const search = await client.callTool({
    name: "search_markdown",
    arguments: { query: "Codex", path: suppliedRoot ? "00-系统入口" : "notes" }
  });
  if (search.isError) throw new Error("Markdown search failed");
  let escaped = false;
  try {
    const result = await client.callTool({ name: "read_markdown", arguments: { path: "..\\..\\Windows\\win.ini" } });
    escaped = !result.isError;
  } catch {
    escaped = false;
  }
  if (escaped) throw new Error("Traversal protection failed");
  console.log(JSON.stringify({
    ok: true,
    tools: names,
    root_listing: true,
    markdown_read: true,
    markdown_search: true,
    traversal_blocked: true
  }, null, 2));
} finally {
  await client.close();
  if (temporaryRoot) await fs.rm(temporaryRoot, { recursive: true, force: true });
}
