# AGENTS.md — CallBuddy Engineering Instructions

Permanent operating instructions for AI agents working in `CallBuddy-AI`.

## 1. Product Direction & Boundaries
- **Goal:** Evolve `CallBuddy-AI` into a unified, cross-platform (Web, future Windows, future Android) internet voice communication ecosystem for human-to-human calling, direct AI calling, and AI-assisted group calling over a single modular-monolith backend and shared calling protocol.
- **Core Identity:** Permanent internal `userId` + mutable, unique public `@tag` (e.g., `@rishi`). Never use `@tag` as a database primary key.
- **PSTN Boundary:** Initial core is internet app-to-app calling only. Do **not** implement PSTN/mobile carrier dialing unless explicitly instructed in a future phase.
- **UI Continuity:** Evolve existing Call Studio as the calling entry point and preserve working Voice Room functionality; never build a competing standalone web app.

## 2. Project Memory Map (Read Relevant Files First)
- [docs/PROJECT_CHARTER.md](docs/PROJECT_CHARTER.md) — Product vision, target architecture, and Phase 0–8 roadmap.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Verified **currently implemented** system state.
- [docs/DEVELOPMENT_STATUS.md](docs/DEVELOPMENT_STATUS.md) — Current phase, completed units, blockers, and next atomic task.
- [docs/DECISIONS.md](docs/DECISIONS.md) — Architecture decision records (ADRs).
- [docs/CALLING_MIGRATION_MAP.md](docs/CALLING_MIGRATION_MAP.md) — Audit of Call Studio vs. Voice Room, reusable modules, and browser dependencies.
- [docs/CALLING_PROTOCOL.md](docs/CALLING_PROTOCOL.md) — Proposed platform-independent calling contract (`PROPOSED` until implemented).

## 3. Non-Negotiable Preservation Rules
1. Never overwrite working code merely for stylistic preference.
2. Never delete existing features (Auth, Chat, Memory Snapshots, Voice Rooms, Privacy Controls, Voice Archive) without an approved migration plan.
3. Never perform broad unrelated refactors during a focused task.
4. Inspect all callers, tests, and schemas before modifying any shared service or model.
5. Never silently alter existing REST contracts or Socket.IO event names (`voice-room:*`, `webrtc:*`).
6. Preserve backward compatibility for existing MongoDB documents (`User`, `Session`, `VoiceRoom`).
7. Never remove or weaken tests to pass builds; never fabricate test/command output.
8. Never assume a feature is operational because UI controls exist (e.g., locked Call Studio form).
9. Never commit `.env` files, API keys, tokens, or private user data.
10. Never run destructive Git commands (`reset --hard`, `clean -fd`, `--force` push) or `git add .`.
11. Never introduce paid external infrastructure without documenting cost implications first.

## 4. Two-Agent Writer / Gravitas Reviewer Workflow
Every code or architecture change uses strict separation between implementation and review:
- **Writer:** Exactly one agent implements the smallest complete atomic unit, writes/updates tests, and runs verification (`cd backend && npm test`, `cd frontend && npm run lint`, `cd frontend && npm run build`).
- **Independent Reviewer (Gravitas):** Invoke an independent review subagent (`code-reviewer` or `architect` via `invoke_subagent`) using the `gravitas` skill (`~/.gemini/config/skills/gravitas/SKILL.md`) to inspect the actual modified files and parent-supplied `git diff` / `git status` (read-only subagents in Antigravity lack shell execution)—never merely trust the writer's summary. Reviewer checks correctness, security/auth, backward compatibility, race conditions, cleanup, and test quality without rewriting implementation itself.
- **Fix & Re-verify:** Writer resolves blocking/high findings, re-runs checks, and reviewer re-verifies before committing.
- **Transparency:** If an independent subagent cannot run in a given environment, state that limitation explicitly instead of claiming independent review occurred.

## 5. Task Execution Protocol (Per Atomic Unit)
1. **Load Context:** Read `AGENTS.md`, `docs/DEVELOPMENT_STATUS.md`, and task-relevant docs.
2. **Inspect:** Check `git status`, callers, schemas, and tests.
3. **Define & Plan:** Scope one small, independently testable unit with clear acceptance criteria.
4. **Implement & Verify:** Single writer implements, adds tests, runs targeted + regression checks.
5. **Independent Review:** Gravitas review of actual diff; fix findings and re-verify.
6. **Commit & Push:** Stage only reviewed files (`git add <explicit-paths>`), verify `git diff --cached`, commit with Conventional Commits (`feat(identity): ...`, `fix(signaling): ...`), and push safely (`git push origin main`) only when authorized by the user/task and remote has not diverged.
7. **Update Memory:** Update `docs/DEVELOPMENT_STATUS.md` (and `ARCHITECTURE.md` / `DECISIONS.md` only if changed) and report concisely.

## 6. Token-Efficient Practices
- Inspect only files relevant to the active unit; use search (`rg` / `Select-String`) before reading.
- Do not repeat full repository audits or duplicate charter prose across docs.
- Keep logs and reports concise; never dump raw large outputs.
