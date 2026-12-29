# CallBuddy AI — Everything Claude Code (ECC) Integration Guide

This document records the verified Everything Claude Code (ECC) integration used in the CallBuddy AI Antigravity engineering workflow.

## 1. Upstream Source, Pinned Version, and License

- **Upstream Repository:** `https://github.com/affaan-m/ECC` (Everything Claude Code; npm package `ecc-universal`; `AgentMotus/ecc` and `gclm/everything-claude-code` community mirrors/guides point to the same project family).
- **Author:** Affaan Mustafa
- **License:** MIT (`~/.gemini/config/plugins/ecc/package.json`)
- **Installed Pinned Version:** `ecc-universal` **`2.2.3`**
- **Pinned Upstream Commit:** `4adeee6732a12d1540f49a4d50a38ce8c97f9a53` (`ecc-install-state.json`, schema `ecc.install.v1`)

## 2. Installation Target & Profile

ECC is already installed via Antigravity's native **`antigravity-home`** adapter (`~/.gemini/config/plugins/ecc/ecc-install-state.json`):

- **Target ID:** `antigravity-home` (`kind: "home"`, root `~/.gemini/config/plugins/ecc`)
- **Profile:** `core`
- **Selected Modules (`8`):**
  - `rules-core`
  - `agents-core`
  - `commands-core`
  - `hooks-runtime`
  - `platform-configs`
  - `skill-unified-memory`
  - `workflow-quality`
  - `shared-script-utils`

### Why Project-Local `.agents/` Duplication Is Intentionally Excluded

Per `~/.gemini/config/rules/ecc-global-standards.md`, global ECC assets stay in `~/.gemini/config/` while CallBuddy's repository governance lives in [AGENTS.md](../AGENTS.md) and takes strict precedence. Running `--target antigravity` (`antigravity-project`) into `<repo>/.agents/` when `antigravity-home` (`core`) is already active would duplicate 122 rules, 72 agents, and 54 skills into version control without functional gain.

## 3. Verified Discovered Components

| Component Type | Location | Verified State |
|---|---|---|
| **Agents (`72`)** | `~/.gemini/config/plugins/ecc/agents/*.md` | Active via `invoke_subagent` (`architect`, `planner`, `code-reviewer`, `security-reviewer`, `tdd-guide`, `build-error-resolver`, etc.) |
| **Skills (`54`)** | `~/.gemini/config/plugins/ecc/skills/*/SKILL.md` | Active via progressive disclosure (`tdd-workflow`, `verification-loop`, `intent-driven-development`, `eval-harness`, `ecc-guide`, `configure-ecc`, `agent-sort`, `unified-memory`, etc.) |
| **Rules (`122`)** | `~/.gemini/config/plugins/ecc/rules/*.md` + `~/.gemini/config/rules/` | Active globally (`common-*.md`, `ecc-global-standards.md`, `gravitas.md`), overridden by [AGENTS.md](../AGENTS.md) on conflict |
| **Workflows (`99`)** | `~/.gemini/config/workflows/*.md` | Mapped from upstream ECC `commands/` (`code-review.md`, `build-fix.md`, `ecc-guide.md`, `checkpoint.md`, etc.) |
| **Hooks** | `~/.gemini/config/plugins/ecc/hooks.json` | Maps `PreToolUse`, `PostToolUse`, `Stop` (`ecc-guard`, setup profile `standard`) via `antigravity-hook-bridge.js` |
| **MCP Server** | `~/.gemini/config/plugins/ecc/mcp_config.json` | `ecc-memory` (`memory-mcp.mjs`, exposing `memory_save`, `memory_search`, `memory_read`, `memory_doctor`) |

## 4. Diagnostics & Compatibility Limitations

- **Verified Diagnostics:**
  - `ecc_ecc-memory:memory_doctor` ran cleanly (`schemaVersion: "ecc.memory.doctor.v1"`, `ok: true`, `invalidFileCount: 0`, `duplicateIdCount: 0`, `brokenLinkCount: 0`).
  - CallBuddy's `<repo>/.agents/` directory is empty (`0` tracked/untracked files), confirming zero rule/skill duplication with the home install.
  - Non-relevant language rules in the home bundle (e.g., `angular-*`, `arkts-*`, `cpp-*`) do not match CallBuddy's JavaScript/Node/React files.
- **Compatibility Limitations in Antigravity:**
  1. Claude Code-specific syntax (`Agent(subagent_type: "ecc:...")`, `TodoWrite`, `~/.claude/settings.json` hook toggles) is translated by Antigravity into `invoke_subagent`, `update_steps` / `update_focus`, and `~/.gemini/config/plugins/ecc/hooks.json`.
  2. Read-only Antigravity subagents (`architect`, `code-reviewer`, `security-reviewer`) cannot run shell commands directly; parent agents supply `git diff`, `git status`, and verified test output alongside target file paths.
  3. Upstream repository maintenance scripts (`scripts/doctor.js`, `scripts/harness-audit.js`, `scripts/install-apply.js`) belong to the full `ecc-universal` npm package and are intentionally omitted from the trimmed `antigravity-home` plugin copy (`scripts/` contains runtime hooks, libs, and `memory-mcp.mjs`).

## 5. Intentionally Excluded Components

- Duplicative project-local copies under `.agents/rules/`, `.agents/agents/`, `.agents/skills/`, or `.agent/`.
- Application `package.json` dependencies on `ecc-universal` (ECC remains strictly harness-side tooling, never runtime application code).
- Live network installation scripts or unpinned `@latest` updates during builds/tests.

## 6. How to Verify and Update Safely

- **Health check inside Antigravity:** Invoke `ecc_ecc-memory:memory_doctor` and inspect `~/.gemini/config/plugins/ecc/ecc-install-state.json`.
- **Safe pinned upgrade (human-operated terminal, dry-run first):**
  ```bash
  npx --yes --package ecc-universal@<pinned-version> ecc setup --target antigravity-home --profile core --dry-run --json
  ```
- Inspect any diff against `AGENTS.md` and `~/.gemini/config/rules/` before applying an upgrade.
