import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const suppliedRoot = process.argv[2];
const temporaryBase = suppliedRoot ? null : await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-test-"));
const root = suppliedRoot ?? temporaryBase;
const backupRoot = temporaryBase ? path.join(temporaryBase, "..", `${path.basename(temporaryBase)}-backups`) : undefined;

if (temporaryBase) {
  await fs.mkdir(path.join(root, "notes"));
  await fs.mkdir(path.join(root, "00-ChatGPT系统入口"));
  await fs.mkdir(path.join(root, "01-ChatGPT策略主脑", "项目"), { recursive: true });
  await fs.writeFile(path.join(root, "notes", "readonly.md"), "# Read only\n\nCodex fixture.\n", "utf8");
  await fs.writeFile(path.join(root, "00-ChatGPT系统入口", "existing.md"), "# Existing\n\nVersion one.\n", "utf8");
  await fs.writeFile(path.join(root, "ignored.txt"), "not markdown\n", "utf8");
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [new URL("../src/server.mjs", import.meta.url).pathname.replace(/^\/(.:)/, "$1"), root],
  env: backupRoot ? { ...process.env, OBSIDIAN_MCP_BACKUP_DIR: backupRoot } : process.env
});
const client = new Client({ name: "obsidian-scoped-write-smoke", version: "1.2.0" });

function resultText(result) {
  return result.content?.find((item) => item.type === "text")?.text ?? "";
}

async function expectToolError(name, args, label) {
  const result = await client.callTool({ name, arguments: args });
  if (!result.isError) throw new Error(`${label} unexpectedly succeeded`);
  if (!resultText(result)) throw new Error(`${label} returned an empty tool error`);
}

async function fileSha256(file) {
  return crypto.createHash("sha256").update(await fs.readFile(file)).digest("hex");
}

try {
  await client.connect(transport);
  const tools = await client.listTools();
  const names = tools.tools.map((tool) => tool.name).sort();
  const expected = ["create_directory", "create_markdown", "get_file_info", "list_directory", "read_markdown", "search_markdown", "update_markdown"];
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected tools: ${names.join(", ")}`);
  }
  if (names.some((name) => /delete|move|rename/i.test(name))) {
    throw new Error("Destructive file tool was exposed");
  }
  const createTool = tools.tools.find((tool) => tool.name === "create_markdown");
  const createDirectoryTool = tools.tools.find((tool) => tool.name === "create_directory");
  const updateTool = tools.tools.find((tool) => tool.name === "update_markdown");
  if (createDirectoryTool?.annotations?.readOnlyHint !== false || createDirectoryTool?.annotations?.destructiveHint !== false) {
    throw new Error("Create directory tool annotations are incorrect");
  }
  if (createTool?.annotations?.readOnlyHint !== false || createTool?.annotations?.destructiveHint !== false) {
    throw new Error("Create tool annotations are incorrect");
  }
  if (updateTool?.annotations?.readOnlyHint !== false || updateTool?.annotations?.destructiveHint !== true) {
    throw new Error("Update tool annotations are incorrect");
  }

  const listing = await client.callTool({ name: "list_directory", arguments: { path: "." } });
  if (listing.isError) throw new Error("Root listing failed");
  const read = await client.callTool({
    name: "read_markdown",
    arguments: { path: suppliedRoot ? "00-系统入口/00-Codex启动协议.md" : "notes/readonly.md" }
  });
  if (read.isError || !resultText(read)) throw new Error("Markdown read failed");
  const search = await client.callTool({
    name: "search_markdown",
    arguments: { query: "Codex", path: suppliedRoot ? "00-系统入口" : "notes" }
  });
  if (search.isError) throw new Error("Markdown search failed");
  await expectToolError("read_markdown", { path: "../../Windows/win.ini" }, "Read traversal");

  if (!temporaryBase) {
    console.log(JSON.stringify({
      ok: true,
      tools: names,
      root_listing: true,
      markdown_read: true,
      markdown_search: true,
      traversal_blocked: true,
      write_tests: "skipped for supplied real Vault"
    }, null, 2));
  } else {
    const createdDirectoryPath = "00-ChatGPT系统入口/新文件夹";
    const createdDirectory = await client.callTool({
      name: "create_directory",
      arguments: { path: createdDirectoryPath }
    });
    if (createdDirectory.isError) throw new Error(`Allowed directory create failed: ${resultText(createdDirectory)}`);
    if (!(await fs.stat(path.join(root, createdDirectoryPath))).isDirectory()) throw new Error("Created directory missing");

    const secondDirectory = await client.callTool({
      name: "create_directory",
      arguments: { path: "01-ChatGPT策略主脑/项目/新目录" }
    });
    if (secondDirectory.isError) throw new Error("Second write root directory create failed");

    await expectToolError("create_directory", { path: createdDirectoryPath }, "Existing directory create");
    await expectToolError("create_directory", { path: "00-ChatGPT系统入口/.hidden" }, "Hidden directory create");
    await expectToolError("create_directory", { path: "00-ChatGPT系统入口/missing/child" }, "Missing parent directory create");
    await expectToolError("create_directory", { path: "notes/forbidden" }, "Forbidden directory create");
    await expectToolError("create_directory", { path: "../escape" }, "Directory traversal");
    await expectToolError("create_directory", { path: path.resolve(root, "00-ChatGPT系统入口", "absolute") }, "Absolute directory create");

    const createPath = "00-ChatGPT系统入口/created.md";
    const createContent = "# Created\n\nCreated by scoped MCP test.\n";
    const created = await client.callTool({ name: "create_markdown", arguments: { path: createPath, content: createContent } });
    if (created.isError) throw new Error(`Allowed create failed: ${resultText(created)}`);
    if (await fs.readFile(path.join(root, createPath), "utf8") !== createContent) throw new Error("Created content mismatch");

    const secondCreate = await client.callTool({
      name: "create_markdown",
      arguments: { path: "01-ChatGPT策略主脑/项目/new.md", content: "# Second allowed root\n" }
    });
    if (secondCreate.isError) throw new Error("Second write root create failed");

    await expectToolError("create_markdown", { path: createPath, content: "overwrite" }, "Create overwrite");
    await expectToolError("create_markdown", { path: "notes/forbidden.md", content: "forbidden" }, "Forbidden directory create");
    await expectToolError("create_markdown", { path: "00-ChatGPT系统入口/not-markdown.txt", content: "forbidden" }, "Non-Markdown create");
    await expectToolError("create_markdown", { path: "../escape.md", content: "forbidden" }, "Write traversal");
    await expectToolError("create_markdown", { path: path.resolve(root, "00-ChatGPT系统入口", "absolute.md"), content: "forbidden" }, "Absolute write");

    const existingRelative = "00-ChatGPT系统入口/existing.md";
    const existingFile = path.join(root, existingRelative);
    const oldContent = await fs.readFile(existingFile, "utf8");
    const info = await client.callTool({ name: "get_file_info", arguments: { path: existingRelative } });
    if (info.isError) throw new Error("File info failed");
    const metadata = JSON.parse(resultText(info));
    if (!metadata.writable || metadata.sha256 !== await fileSha256(existingFile)) throw new Error("Writable metadata or hash incorrect");

    await expectToolError("update_markdown", {
      path: existingRelative,
      content: "# Wrong hash\n",
      expected_sha256: "0".repeat(64)
    }, "Stale hash update");
    if (await fs.readFile(existingFile, "utf8") !== oldContent) throw new Error("Stale hash changed the file");

    const newContent = "# Existing\n\nVersion two.\n";
    const updated = await client.callTool({
      name: "update_markdown",
      arguments: { path: existingRelative, content: newContent, expected_sha256: metadata.sha256 }
    });
    if (updated.isError) throw new Error(`Allowed update failed: ${resultText(updated)}`);
    const updateResult = JSON.parse(resultText(updated));
    if (!updateResult.backup_id || updateResult.sha256 !== await fileSha256(existingFile)) throw new Error("Update result missing backup or hash");
    if (await fs.readFile(existingFile, "utf8") !== newContent) throw new Error("Updated content mismatch");
    const backupFile = path.join(backupRoot, updateResult.backup_id, existingRelative);
    if (await fs.readFile(backupFile, "utf8") !== oldContent) throw new Error("Backup content mismatch");

    const concurrentInfo = JSON.parse(resultText(await client.callTool({
      name: "get_file_info",
      arguments: { path: existingRelative }
    })));
    const concurrentResults = await Promise.all([
      client.callTool({
        name: "update_markdown",
        arguments: { path: existingRelative, content: "# Concurrent A\n", expected_sha256: concurrentInfo.sha256 }
      }),
      client.callTool({
        name: "update_markdown",
        arguments: { path: existingRelative, content: "# Concurrent B\n", expected_sha256: concurrentInfo.sha256 }
      })
    ]);
    if (concurrentResults.filter((result) => !result.isError).length !== 1
      || concurrentResults.filter((result) => result.isError).length !== 1) {
      throw new Error("Concurrent updates did not produce exactly one success and one stale-version rejection");
    }
    const concurrentContent = await fs.readFile(existingFile, "utf8");
    if (!["# Concurrent A\n", "# Concurrent B\n"].includes(concurrentContent)) {
      throw new Error("Concurrent update wrote unexpected content");
    }

    const readOnlyInfo = JSON.parse(resultText(await client.callTool({ name: "get_file_info", arguments: { path: "notes/readonly.md" } })));
    if (readOnlyInfo.writable) throw new Error("Read-only directory reported writable");
    await expectToolError("update_markdown", {
      path: "notes/readonly.md",
      content: "forbidden",
      expected_sha256: readOnlyInfo.sha256
    }, "Forbidden directory update");

    let symlinkTest = "skipped";
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-outside-"));
    try {
      await fs.writeFile(path.join(outside, "outside.md"), "# Outside\n", "utf8");
      const link = path.join(root, "00-ChatGPT系统入口", "outside-link");
      await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
      await expectToolError("create_directory", {
        path: "00-ChatGPT系统入口/outside-link/escaped-directory"
      }, "Symlink directory creation escape");
      await expectToolError("create_markdown", {
        path: "00-ChatGPT系统入口/outside-link/escape.md",
        content: "forbidden"
      }, "Symlink directory escape");
      if (await fs.stat(path.join(outside, "outside.md")).then(() => true)) symlinkTest = "passed";
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }

    const searchLimitDirectory = path.join(root, "search-limit");
    await fs.mkdir(searchLimitDirectory);
    for (let index = 0; index <= 1000; index += 1) {
      await fs.writeFile(path.join(searchLimitDirectory, `${String(index).padStart(4, "0")}.md`), "no match\n", "utf8");
    }
    await expectToolError("search_markdown", {
      path: "search-limit",
      query: "needle-not-present"
    }, "Search file limit");

    console.log(JSON.stringify({
      ok: true,
      tools: names,
      read_everywhere: true,
      create_directory_allowed_roots: true,
      create_directory_existing_blocked: true,
      create_directory_hidden_blocked: true,
      create_directory_missing_parent_blocked: true,
      create_allowed_roots: true,
      create_overwrite_blocked: true,
      update_with_sha256: true,
      concurrent_update_serialization: true,
      stale_update_blocked: true,
      backup_verified: true,
      forbidden_directory_blocked: true,
      non_markdown_blocked: true,
      absolute_and_traversal_blocked: true,
      symlink_escape: symlinkTest,
      search_file_limit: true,
      destructive_tools_absent: true
    }, null, 2));
  }
} finally {
  await client.close();
  if (temporaryBase) {
    await fs.rm(temporaryBase, { recursive: true, force: true });
    await fs.rm(backupRoot, { recursive: true, force: true });
  }
}
