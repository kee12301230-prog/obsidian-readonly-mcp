# Obsidian Read-only MCP

只读访问指定 Obsidian Vault 的 MCP 服务，提供目录列出、Markdown 读取、搜索和文件信息能力。

## 本地验证

```powershell
npm ci
npm test
```

测试默认创建临时 Vault，不接触个人 Obsidian 数据。传入真实 Vault 路径可进行手工集成验证。

## 开发流程

- `main` 始终保持可发布。
- 所有仓库变更使用短生命周期分支和 Pull Request。
- CI 通过后才能合并，默认使用 squash merge。
- 架构、安全边界、数据格式、长期依赖或多个独立 PR 的大功能：父 Issue、Sub-issues、ADR、PR、CI 和回滚记录。
- 小补丁：单一 Issue 或 PR、最小改动、最小测试和回滚说明。

### 轻量补丁验收

- 验收：运行 `npm test`，并由 Pull Request 的 CI 检查通过后合并。
- 回滚：在 GitHub 上还原对应的 squash commit。
