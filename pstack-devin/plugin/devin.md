# pstack on Devin (Cloud & Local)

pstack was written for Cursor. This plugin is an automatic conversion of it (see `pstack-devin/` in `souljazzfunk/lab`). Paths, tool names, and platform-specific instructions were rewritten where the change is mechanical. For everything else, read a Cursor term in a skill as the Devin equivalent below.

This plugin works in both **Devin Cloud** (web / Slack / API sessions) and **Devin Local** (Devin CLI / Devin Desktop). Where the two surfaces differ, both equivalents are listed.

## Tools

| Cursor (in the skills) | Devin Cloud | Devin Local (CLI / Desktop) |
|---|---|---|
| `Task` tool / subagent spawn | `run_subagent` (for lightweight subtasks in this VM) or `devin_session_create` / `dynamic-workflows` (for isolated parallel workers). | Subagent tool (`subagent_general`, `subagent_explore`, or custom plugin subagents). |
| `subagent_type: "poteto-agent"`, `"comment-sicko"` | Plugin `agents/` are not auto-loaded in Cloud yet. Pass `Read <pstack plugin root>/agents/<name>.md` as the first instruction to `run_subagent` (or a child session). | Loaded directly as custom subagents `pstack:poteto-agent` and `pstack:comment-sicko`. |
| `readonly: true` | Tell the subagent in its prompt that it must not edit files (read-only). | Use `subagent_explore` or instruct the subagent not to edit files. |
| `readonly: false` / "agent mode" | Default. Nothing to set. | Default. Nothing to set. |
| `run_in_background: true` | `run_subagent` runs asynchronously; wait/read with `read_subagent`. Child sessions notify via `notify_on_response=true`. | Background subagent execution. |
| `environment: "cloud"` (`/swarm`) | Either spawn parallel local git worktrees inside this VM (keep concurrency around 3–5), or fan out with child sessions / `dynamic-workflows` (`run_workflow`) for 5+ independent units. | Run workers locally in git worktrees (`git worktree add`). Keep concurrency around 3–5 so the machine stays responsive. |
| `environment: "local"` | Run in the current working tree without a separate worktree. | Run in the current working tree without a separate worktree. |
| `cloud_base_branch` | Name the branch in the worker brief and have the worker check it out in its worktree first. | Same: name the branch in the brief and check it out in the worktree first. |
| `AskQuestion` | `message_user` with `content_type="user_question"` (for discrete choices) or plain `message_user` with `block_on_user=true`. | Interactive prompt to the user. |
| `Shell` | `exec` tool. | Shell execution tool. |
| Todolist tool | `task_create`, `task_update`, `task_list`. | Built-in task/todo tracking. |

## Models and configuration

Devin manages model selection at the session/mode level rather than via Cursor model slugs (`claude-opus-<version>-<effort>`, `gemini-<version>-<name>-<effort>`, etc.).

- Ignore Cursor model slugs, reasoning budgets (`large`, `medium`, `small`), effort suffixes (`-xhigh`, `-high`), and `-fast` flags.
- Treat `default` (the active Devin session model) as the model for every role.
- For panel skills (`/pstack:arena`, `/pstack:interrogate`), candidates run on the active Devin model with distinct briefs/perspectives rather than different vendors; the rest of the workflow (rubric, independent candidates, cross-judge, grafting, verification) is unchanged.
- Per-role / concurrency preferences live in `~/.devin/pstack-config.md`, written by `/pstack:setup-pstack`.

## Transcripts and session history

Cursor and Claude Code store chat history as local JSONL files (`~/.cursor/projects/...` or `~/.claude/projects/...`). Devin handles history differently:

- **Devin Cloud:** Past sessions live server-side. Use `devin_session_search` and `devin_session_events` to search and inspect prior sessions, combined with `git` and `gh` for live repository/PR state.
- **Devin Local (CLI / Desktop):** Use the local session history, `git`, and `gh` for live state.
- **`worktree-audit.sh`:** Checks `PSTACK_TRANSCRIPTS_DIR` if set; otherwise leaves `LAST_CHAT` as `-` without failing and still classifies every worktree by size, merge state, dirty state, remote, and PR state.

## Paths to pstack's own files

Upstream runs from inside the `cursor/plugins` repository, so it names pstack files by repository path (`pstack/skills/swarm/SKILL.md`) and re-reads them from trunk with `git show origin/main:pstack/...`. Here pstack is an installed Devin plugin, and the build rewrote those paths to `<pstack plugin root>/skills/...`.

`<pstack plugin root>` is the directory two levels above any pstack skill's base directory, where this `devin.md` file lives. Read files there with the `read` tool or `cat`. A `git show origin/main:` path that does not start with `pstack/` points into the user's own repository and works as written.

## Bundled scripts and CLI dependencies

Three skills ship executable scripts:

1. `skills/poteto-mode/scripts/watch-pr/watch-pr` — requires `bun` and `gh` (authenticated via `gh auth login` or `GH_TOKEN`/`GITHUB_TOKEN`).
2. `skills/poteto-mode/scripts/worktree-audit.sh` — requires `bash`, `git`, `jq`, `rg` (ripgrep), and optionally `gh`.
3. `skills/show-me-your-work/scripts/log.sh` — requires POSIX `bash` / coreutils only.
4. `skills/statechart/scripts/statechart` — requires Node 22.18–22.x / 23.6+, Bun 1.1.5+, or Deno 2.0+; optionally `mise` for TLA+ (Java + TLC) and Lean 4 (`v4.34.1`).

Run `pstack-devin/setup.sh` from `souljazzfunk/lab` (or add it to your Devin repository blueprint) to verify and install these dependencies on both Linux (Cloud) and macOS/Linux (Local).

## Other Cursor mentions left in the text

| The skill says | In Devin |
|---|---|
| Cursor's built-in `create-skill` skill | Write `SKILL.md` directly under `.devin/skills/<name>/SKILL.md` (project) or save via `manage_plugin` (personal/org plugin). |
| Cursor's `/loop` command | Use Devin Schedules/Automations (`managing-automations`) for recurring cloud loops, or iterate in-session with `wait` / `git_pr_checks`. |
| Cursor's built-in `babysit` skill | Follow pstack's `playbooks/babysit.md` and use `git_pr_checks` / `git_view_pr` (Cloud) or `watch-pr` (Cloud & Local). |
| "list the available MCPs from the Cursor environment" / the `mcps/` directory | Use Devin's loaded MCP tools (discover via `__tool_search__` in Cloud or configured MCP servers in Local). |
| "a Cursor restart" | Starting a new Devin session. |
| `/add-plugin pstack`, or installing from Customize in the sidebar (`/poteto-help`) | `devin plugins install souljazzfunk/lab#pstack-devin/plugin` (CLI/Desktop, syncs to Cloud) or install from GitHub URL in Devin Web Customize > Plugins. |
| Links to `https://github.com/cursor/plugins/blob/main/pstack/docs/guide/...` (`/poteto-help`) | Upstream's guide is not shipped in this plugin. Remember it describes Cursor. |

## Not converted

These rely on Cursor-only features that Devin handles differently or does not have. The text is kept for reference:

- **Cursor automations and routines** (the `make-bot-ui` webhook URL, and upstream's `automations/`, which is not shipped here). Use Devin Automations (`managing-automations`) instead.
- **Custom Modes.** `/pstack:poteto-mode` cannot be pinned as a Cursor Custom Mode. Invoke it per task, or add a short pointer in your repository's `AGENTS.md`.
- **`cursor-team-kit` skills** (`control-ui`, `control-cli`, `/deslop`). Use your project's own verification skill (`/pstack:create-verification-skill`), `testing_agent` (Cloud UI verification), or `/pstack:unslop`.
- **Multi-vendor model panels.** `/pstack:arena` and `/pstack:interrogate` run candidates on Devin's active model rather than different third-party vendor slugs.
