#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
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
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 100;
const MAX_SEARCH_FILES = 1000;
const MAX_SEARCH_BYTES = 64 * 1024 * 1024;
const MAX_SEARCH_ENTRIES = 10000;
const WRITE_ROOT_NAMES = ["00-ChatGPT系统入口", "01-ChatGPT策略主脑"];
const updateLocks = new Map();
const backupRoot = path.resolve(
  process.env.OBSIDIAN_MCP_BACKUP_DIR
    ?? path.join(process.env.LOCALAPPDATA ?? os.homedir(), "OpenAI", "obsidian-mcp", "backups")
);

function normalizeForCompare(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isInside(candidatePath, basePath) {
  const candidate = normalizeForCompare(path.resolve(candidatePath));
  const base = normalizeForCompare(path.resolve(basePath));
  return candidate === base || candidate.startsWith(`${base}${path.sep}`);
}

if (isInside(backupRoot, root)) {
  throw new Error("备份目录必须位于 Obsidian Vault 外部");
}

const writeRoots = [];
for (const name of WRITE_ROOT_NAMES) {
  const realPath = await fs.realpath(path.join(root, name));
  const stat = await fs.stat(realPath);
  if (!stat.isDirectory() || !isInside(realPath, root)) {
    throw new Error(`可写目录不可用：${name}`);
  }
  writeRoots.push({ name, realPath });
}

function normalizeRelativeInput(input = ".") {
  if (typeof input !== "string" || input.includes("\0")) {
    throw new Error("路径格式无效");
  }
  if (path.win32.isAbsolute(input) || path.posix.isAbsolute(input)) {
    throw new Error("只接受 Vault 内的相对路径");
  }
  return input.replace(/[\\/]+/g, path.sep);
}

function validateRelativeInput(input = ".") {
  const normalized = normalizeRelativeInput(input);
  const resolved = path.resolve(root, normalized);
  if (!isInside(resolved, root)) {
    throw new Error("路径超出允许的 Obsidian Vault");
  }
  return resolved;
}

async function resolveExisting(input = ".") {
  const candidate = validateRelativeInput(input);
  const real = await fs.realpath(candidate);
  if (!isInside(real, root)) {
    throw new Error("符号链接指向允许范围之外");
  }
  return real;
}

function relativeFromRoot(absolutePath) {
  const relative = path.relative(root, absolutePath);
  return relative || ".";
}

function requireMarkdown(filePath, action = "操作") {
  if (path.extname(filePath).toLowerCase() !== ".md") {
    throw new Error(`${action}只允许 Markdown（.md）文件`);
  }
}

function requireContentSize(content) {
  const size = Buffer.byteLength(content, "utf8");
  if (size > MAX_FILE_BYTES) {
    throw new Error("Markdown 内容超过 2 MiB 写入上限");
  }
  return size;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function jsonResult(value) {
  return textResult(JSON.stringify(value, null, 2));
}

function findWriteRoot(absolutePath) {
  return writeRoots.find(({ realPath }) => isInside(absolutePath, realPath));
}

function requireLexicalWriteScope(candidate) {
  const relative = path.relative(root, candidate);
  const [topLevel] = relative.split(path.sep);
  const allowed = WRITE_ROOT_NAMES.some((name) => normalizeForCompare(name) === normalizeForCompare(topLevel));
  if (!allowed) {
    throw new Error(`写入只允许以下目录：${WRITE_ROOT_NAMES.join("、")}`);
  }
}

async function resolveWritableTarget(input, mustExist) {
  const candidate = validateRelativeInput(input);
  requireMarkdown(candidate, "写入");
  requireLexicalWriteScope(candidate);

  const parentReal = await fs.realpath(path.dirname(candidate));
  if (!isInside(parentReal, root) || !findWriteRoot(parentReal)) {
    throw new Error("目标父目录不在允许的写入范围内");
  }

  const target = path.join(parentReal, path.basename(candidate));
  if (mustExist) {
    const targetStat = await fs.lstat(target);
    if (targetStat.isSymbolicLink()) {
      throw new Error("禁止通过符号链接更新文件");
    }
    const targetReal = await fs.realpath(target);
    if (!findWriteRoot(targetReal)) {
      throw new Error("目标文件不在允许的写入范围内");
    }
    return targetReal;
  }

  try {
    await fs.lstat(target);
    throw new Error("目标已存在；创建操作不会覆盖现有文件，请改用更新工具并提供版本哈希");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return target;
}

function requireVisibleDirectoryPath(candidate) {
  const relative = path.relative(root, candidate);
  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.length < 2) {
    throw new Error("必须在允许的 ChatGPT 目录内创建子文件夹");
  }
  if (segments.some((segment) => segment.startsWith("."))) {
    throw new Error("禁止创建或写入隐藏目录");
  }
  const name = segments.at(-1);
  if (!name || Buffer.byteLength(name, "utf8") > 255) {
    throw new Error("文件夹名称无效或过长");
  }
  if (/[<>:"|?*\u0000-\u001F]/u.test(name) || /[. ]$/u.test(name)) {
    throw new Error("文件夹名称包含 Windows 不允许的字符或结尾");
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)) {
    throw new Error("文件夹名称是 Windows 保留名称");
  }
}

async function resolveWritableDirectoryTarget(input) {
  const candidate = validateRelativeInput(input);
  requireLexicalWriteScope(candidate);
  requireVisibleDirectoryPath(candidate);

  const parentReal = await fs.realpath(path.dirname(candidate));
  if (!isInside(parentReal, root) || !findWriteRoot(parentReal)) {
    throw new Error("目标父目录不在允许的写入范围内");
  }

  const target = path.join(parentReal, path.basename(candidate));
  try {
    await fs.lstat(target);
    throw new Error("目标已存在；不会修改或覆盖现有文件夹");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return target;
}

async function writeFileAtomically(target, content, exclusive = false) {
  if (exclusive) {
    await fs.writeFile(target, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return;
  }

  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fs.open(temporary, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, target);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function backupExisting(file, content) {
  const backupId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID()}`;
  const relative = relativeFromRoot(file);
  const destination = path.join(backupRoot, backupId, relative);
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await fs.writeFile(destination, content, { flag: "wx", mode: 0o600 });
  return backupId;
}

async function withUpdateLock(file, action) {
  const key = normalizeForCompare(file);
  const previous = updateLocks.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  updateLocks.set(key, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (updateLocks.get(key) === tail) updateLocks.delete(key);
  }
}

async function* walkMarkdown(directory, state = { entries: 0 }) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    state.entries += 1;
    if (state.entries > MAX_SEARCH_ENTRIES) {
      throw new Error(`搜索范围超过 ${MAX_SEARCH_ENTRIES} 个目录项，请缩小搜索目录`);
    }
    const joined = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      yield* walkMarkdown(joined, state);
    } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === ".md") {
      yield joined;
    }
  }
}

const server = new McpServer({ name: "obsidian-vault-mcp-server", version: "1.2.0" });

server.registerTool(
  "list_directory",
  {
    title: "列出 Obsidian 目录",
    description: "列出 Vault 内指定目录的子目录和 Markdown 文件。不会显示隐藏目录或非 Markdown 文件。",
    inputSchema: z.object({ path: z.string().optional().describe("Vault 内相对路径，默认根目录") }).strict(),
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
    inputSchema: z.object({ path: z.string().describe("Vault 内 Markdown 文件的相对路径") }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  async ({ path: requestedPath }) => {
    const file = await resolveExisting(requestedPath);
    requireMarkdown(file, "读取");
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
    description: `在 Vault 指定目录内搜索 Markdown 文件名和正文，最多返回 ${MAX_SEARCH_RESULTS} 条匹配；单次最多扫描 ${MAX_SEARCH_FILES} 个 Markdown、读取 ${MAX_SEARCH_BYTES / 1024 / 1024} MiB。`,
    inputSchema: z.object({
      query: z.string().min(1).max(200).describe("不区分大小写的搜索文本"),
      path: z.string().optional().describe("Vault 内相对目录，默认根目录")
    }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  async ({ query, path: requestedPath }) => {
    const directory = await resolveExisting(requestedPath ?? ".");
    const stat = await fs.stat(directory);
    if (!stat.isDirectory()) throw new Error("搜索范围不是目录");
    const needle = query.toLocaleLowerCase("zh-CN");
    const matches = [];
    let scannedFiles = 0;
    let scannedBytes = 0;
    for await (const file of walkMarkdown(directory)) {
      if (matches.length >= MAX_SEARCH_RESULTS) break;
      scannedFiles += 1;
      if (scannedFiles > MAX_SEARCH_FILES) {
        throw new Error(`搜索范围超过 ${MAX_SEARCH_FILES} 个 Markdown，请缩小搜索目录`);
      }
      const fileStat = await fs.stat(file);
      if (fileStat.size > MAX_FILE_BYTES) continue;
      scannedBytes += fileStat.size;
      if (scannedBytes > MAX_SEARCH_BYTES) {
        throw new Error(`搜索读取量超过 ${MAX_SEARCH_BYTES / 1024 / 1024} MiB，请缩小搜索目录`);
      }
      const relative = relativeFromRoot(file);
      const content = await fs.readFile(file, "utf8");
      const lines = content.split(/\r?\n/);
      if (relative.toLocaleLowerCase("zh-CN").includes(needle)) {
        matches.push(`${relative}:（文件名匹配）`);
      }
      for (let index = 0; index < lines.length && matches.length < MAX_SEARCH_RESULTS; index += 1) {
        if (lines[index].toLocaleLowerCase("zh-CN").includes(needle)) {
          matches.push(`${relative}:${index + 1}: ${lines[index].trim().slice(0, 240)}`);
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
    description: "查看 Vault 内 Markdown 文件的相对路径、大小、修改时间、SHA-256 和当前是否允许写入。更新前先调用本工具取得 expected_sha256。",
    inputSchema: z.object({ path: z.string().describe("Vault 内 Markdown 文件的相对路径") }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  async ({ path: requestedPath }) => {
    const file = await resolveExisting(requestedPath);
    requireMarkdown(file, "读取");
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("目标不是文件");
    if (stat.size > MAX_FILE_BYTES) throw new Error("文件超过 2 MiB 读取上限");
    const content = await fs.readFile(file);
    return jsonResult({
      path: relativeFromRoot(file),
      size_bytes: stat.size,
      modified_at: stat.mtime.toISOString(),
      sha256: sha256(content),
      writable: Boolean(findWriteRoot(file))
    });
  }
);

server.registerTool(
  "create_directory",
  {
    title: "在 ChatGPT 专属目录创建文件夹",
    description: `创建一个普通子文件夹。只允许 ${WRITE_ROOT_NAMES.join("、")}；父目录必须已存在；每次只创建一级；同名目标、隐藏目录、越界路径和符号链接逃逸均拒绝。`,
    inputSchema: z.object({
      path: z.string().min(2).max(500).describe("两个允许目录之一内、要新建的普通文件夹相对路径")
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  async ({ path: requestedPath }) => {
    const directory = await resolveWritableDirectoryTarget(requestedPath);
    await fs.mkdir(directory, { mode: 0o700 });
    return jsonResult({ path: relativeFromRoot(directory), created: true, type: "directory" });
  }
);

server.registerTool(
  "create_markdown",
  {
    title: "在 ChatGPT 专属目录创建 Markdown",
    description: `创建新的 Markdown 文件。只允许 ${WRITE_ROOT_NAMES.join("、")}；父目录必须已存在；目标已存在时拒绝，绝不覆盖。返回相对路径、字节数和 SHA-256。`,
    inputSchema: z.object({
      path: z.string().min(4).max(500).describe("两个允许目录之一内的相对 .md 路径"),
      content: z.string().max(MAX_FILE_BYTES).describe("要写入的完整 Markdown 内容，UTF-8，最大 2 MiB")
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  async ({ path: requestedPath, content }) => {
    const size = requireContentSize(content);
    const file = await resolveWritableTarget(requestedPath, false);
    await writeFileAtomically(file, content, true);
    return jsonResult({ path: relativeFromRoot(file), size_bytes: size, sha256: sha256(content), created: true });
  }
);

server.registerTool(
  "update_markdown",
  {
    title: "更新 ChatGPT 专属目录中的 Markdown",
    description: `完整替换已有 Markdown。只允许 ${WRITE_ROOT_NAMES.join("、")}；必须提交 get_file_info 返回的 expected_sha256，版本变化时拒绝；更新前在 Vault 外自动备份。返回新哈希和备份 ID。`,
    inputSchema: z.object({
      path: z.string().min(4).max(500).describe("两个允许目录之一内的已有 .md 相对路径"),
      content: z.string().max(MAX_FILE_BYTES).describe("替换后的完整 Markdown 内容，UTF-8，最大 2 MiB"),
      expected_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).describe("更新前通过 get_file_info 获取的 SHA-256")
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  async ({ path: requestedPath, content, expected_sha256: expectedSha256 }) => {
    const size = requireContentSize(content);
    const file = await resolveWritableTarget(requestedPath, true);
    return withUpdateLock(file, async () => {
      const stat = await fs.stat(file);
      if (!stat.isFile()) throw new Error("目标不是文件");
      if (stat.size > MAX_FILE_BYTES) throw new Error("文件超过 2 MiB 更新上限");

      const previous = await fs.readFile(file);
      const actualSha256 = sha256(previous);
      if (actualSha256 !== expectedSha256.toLowerCase()) {
        throw new Error(`文件版本已变化，拒绝覆盖。请重新读取文件信息并使用最新 SHA-256；当前 SHA-256：${actualSha256}`);
      }

      const backupId = await backupExisting(file, previous);
      const beforeReplace = await fs.readFile(file);
      if (sha256(beforeReplace) !== actualSha256) {
        throw new Error("文件在备份后再次发生变化，已拒绝覆盖。请重新读取文件信息后重试");
      }
      await writeFileAtomically(file, content);
      const written = await fs.readFile(file);
      return jsonResult({
        path: relativeFromRoot(file),
        size_bytes: size,
        sha256: sha256(written),
        previous_sha256: actualSha256,
        backup_id: backupId,
        updated: true
      });
    });
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`Obsidian MCP active: ${root}; write roots: ${WRITE_ROOT_NAMES.join(", ")}`);
