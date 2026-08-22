#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const configuredRoot = process.argv[2];
if (!configuredRoot) {
  console.error("Usage: node src/server.mjs <obsidian-vault-directory>");
  process.exit(1);
}

const root = await fs.realpath(path.resolve(configuredRoot));
const rootWithSeparator = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 100;

function normalizeForCompare(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isInsideRoot(realPath) {
  const candidate = normalizeForCompare(realPath);
  const boundary = normalizeForCompare(rootWithSeparator);
  return candidate === normalizeForCompare(root) || candidate.startsWith(boundary);
}

function validateRelativeInput(input = ".") {
  if (typeof input !== "string" || input.includes("\0")) {
    throw new Error("路径格式无效");
  }
  if (path.isAbsolute(input)) {
    throw new Error("只接受 Vault 内的相对路径");
  }
  const resolved = path.resolve(root, input);
  if (!isInsideRoot(resolved)) {
    throw new Error("路径超出允许的 Obsidian Vault");
  }
  return resolved;
}

async function resolveExisting(input = ".") {
  const candidate = validateRelativeInput(input);
  const real = await fs.realpath(candidate);
  if (!isInsideRoot(real)) {
    throw new Error("符号链接指向允许范围之外");
  }
  return real;
}

function relativeFromRoot(absolutePath) {
  const relative = path.relative(root, absolutePath);
  return relative || ".";
}

function requireMarkdown(filePath) {
  if (path.extname(filePath).toLowerCase() !== ".md") {
    throw new Error("只允许读取 Markdown（.md）文件");
  }
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

async function walkMarkdown(directory, results = []) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const joined = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await walkMarkdown(joined, results);
    } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === ".md") {
      results.push(joined);
    }
  }
  return results;
}

const server = new McpServer({ name: "obsidian-readonly", version: "1.0.0" });

server.registerTool(
  "list_directory",
  {
    title: "列出 Obsidian 目录",
    description: "列出 Vault 内指定目录的子目录和 Markdown 文件。不会显示隐藏目录或非 Markdown 文件。",
    inputSchema: { path: z.string().optional().describe("Vault 内相对路径，默认根目录") },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  async ({ path: requestedPath }) => {
    const directory = await resolveExisting(requestedPath ?? ".");
    const stat = await fs.stat(directory);
    if (!stat.isDirectory()) throw new Error("目标不是目录");
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const visible = entries
      .filter((entry) => !entry.name.startsWith("."))
      .filter((entry) => entry.isDirectory() || (entry.isFile() && path.extname(entry.name).toLowerCase() === ".md"))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, "zh-CN"))
      .map((entry) => `${entry.isDirectory() ? "[DIR]" : "[MD]"} ${entry.name}`);
    return textResult(visible.length ? visible.join("\n") : "（目录为空）");
  }
);

server.registerTool(
  "read_markdown",
  {
    title: "读取 Markdown",
    description: "读取 Vault 内单个 Markdown 文件，最大 2 MiB。",
    inputSchema: { path: z.string().describe("Vault 内 Markdown 文件的相对路径") },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  async ({ path: requestedPath }) => {
    const file = await resolveExisting(requestedPath);
    requireMarkdown(file);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("目标不是文件");
    if (stat.size > MAX_FILE_BYTES) throw new Error("文件超过 2 MiB 读取上限");
    return textResult(await fs.readFile(file, "utf8"));
  }
);

server.registerTool(
  "search_markdown",
  {
    title: "搜索 Markdown",
    description: "在 Vault 指定目录内搜索 Markdown 文件名和正文，最多返回 100 条匹配。",
    inputSchema: {
      query: z.string().min(1).max(200).describe("不区分大小写的搜索文本"),
      path: z.string().optional().describe("Vault 内相对目录，默认根目录")
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  async ({ query, path: requestedPath }) => {
    const directory = await resolveExisting(requestedPath ?? ".");
    const stat = await fs.stat(directory);
    if (!stat.isDirectory()) throw new Error("搜索范围不是目录");
    const needle = query.toLocaleLowerCase("zh-CN");
    const matches = [];
    for (const file of await walkMarkdown(directory)) {
      if (matches.length >= MAX_SEARCH_RESULTS) break;
      const fileStat = await fs.stat(file);
      if (fileStat.size > MAX_FILE_BYTES) continue;
      const relative = relativeFromRoot(file);
      const content = await fs.readFile(file, "utf8");
      const lines = content.split(/\r?\n/);
      if (relative.toLocaleLowerCase("zh-CN").includes(needle)) {
        matches.push(`${relative}:（文件名匹配）`);
      }
      for (let index = 0; index < lines.length && matches.length < MAX_SEARCH_RESULTS; index += 1) {
        if (lines[index].toLocaleLowerCase("zh-CN").includes(needle)) {
          const excerpt = lines[index].trim().slice(0, 240);
          matches.push(`${relative}:${index + 1}: ${excerpt}`);
        }
      }
    }
    return textResult(matches.length ? matches.join("\n") : "未找到匹配内容");
  }
);

server.registerTool(
  "get_file_info",
  {
    title: "查看 Markdown 文件信息",
    description: "查看 Vault 内 Markdown 文件的相对路径、大小和修改时间。",
    inputSchema: { path: z.string().describe("Vault 内 Markdown 文件的相对路径") },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  async ({ path: requestedPath }) => {
    const file = await resolveExisting(requestedPath);
    requireMarkdown(file);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("目标不是文件");
    return textResult(JSON.stringify({
      path: relativeFromRoot(file),
      size_bytes: stat.size,
      modified_at: stat.mtime.toISOString()
    }, null, 2));
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`Obsidian read-only MCP active: ${root}`);
