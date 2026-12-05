---
name: setup-pstack
description: Configure pstack defaults for Devin (Cloud and Local). Writes ~/.devin/pstack-config.md, checks CLI dependencies for bundled scripts, and optionally sets up project verification skills. Use for /setup-pstack or "configure pstack".
---

> **Devin (Cloud & Local):** converted from the Cursor version of pstack. Before running this skill, read `devin.md` at the plugin root (two directories above this skill's base directory). It maps Cursor tools, models and paths to Devin.

# Setup pstack (Devin)

Write `~/.devin/pstack-config.md`, which pstack skills read for concurrency limits and execution preferences on Devin (both Cloud and Local).

This replaces upstream's Cursor version, which writes an always-applied `.mdc` rule and tunes per-slug reasoning effort. Devin manages model selection at the session level, so this setup configures execution defaults and verifies local/container CLI tools instead.

## Steps

### 1. Inspect the environment

Check whether this session is running in **Devin Cloud** (Linux container) or **Devin Local** (Devin CLI / Devin Desktop), and check which CLI tools are available:

- Core: `git`, `bash`, `python3`, `jq`, `rg`, `gh`
- `watch-pr`: `bun`
- `statechart`: `node` (22.18–22.x or 23.6+), `bun` (1.1.5+), or `deno` (2.0+); optionally `mise` for TLA+ / Lean 4
- GitHub auth: `GH_TOKEN` / `GITHUB_TOKEN` environment variable or `gh auth status`

Never write tokens or secrets to `~/.devin/pstack-config.md` or any repo file.

### 2. Load current state

If `~/.devin/pstack-config.md` exists, read it and treat its values as the current choices. Otherwise start from the defaults in step 4.

### 3. Show settings and confirm

Show the current settings and tool check results. Ask the user whether to accept as-is or adjust:

- `swarm max concurrency`: max parallel local worktrees (default `4`; in Cloud you can also use child sessions / `dynamic-workflows` for 5+ independent units)
- `arena candidates`: number of parallel candidates in `/pstack:arena` (default `3`)
- `interrogate reviewers`: number of independent reviewers in `/pstack:interrogate` (default `3`)
- `verification mode`: `local-script` (shell tests/harness) or `testing-agent` (Devin Cloud UI verification when applicable)

### 4. Write the file

Ensure `~/.devin/` exists and overwrite `~/.devin/pstack-config.md` so re-runs stay idempotent:

```markdown
# pstack configuration (Devin Cloud & Local)
# defaults: devin-1
swarm max concurrency: 4
arena candidates: 3
interrogate reviewers: 3
verification mode: local-script
```

### 5. Confirm

Tell the user `~/.devin/pstack-config.md` was written and note any missing optional CLI tools (pointing to `pstack-devin/setup.sh` to install them).

### 6. Offer a verification skill (optional)

Check whether the project has a way to drive the real app for proof (a `.devin/skills/verify-*` skill or an existing test harness). If not, offer once: "want a project-local verification skill, so agents can drive the app the way a user does and prove changes work? I can generate one with /pstack:create-verification-skill." On yes, invoke `/pstack:create-verification-skill`. On no, move on without pushing.

### 7. Offer a formal verification skill (optional)

Check whether the project already has a formal verification skill. If not, offer once: "want a formal verification skill, so agents can prove a key property of your code holds in every case in scope, not only the cases tests reach? I can generate one with /pstack:create-formal-verification-skill." On yes, invoke `/pstack:create-formal-verification-skill`. On no, move on without pushing.
