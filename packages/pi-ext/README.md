# @iurysza/pi-ext

A practical extension pack for [Pi](https://pi.dev): command palettes, code
review, session workflows, terminal integrations, compact UI, skills, and a
theme.

## Install

```bash
pi install npm:@iurysza/pi-ext
```

Restart Pi or run `/reload` after installation.

To load only selected resources, filter the package in `settings.json`:

```json
{
  "packages": [
    {
      "source": "npm:@iurysza/pi-ext",
      "extensions": [
        "extensions/leader-key/index.ts",
        "extensions/review/review.ts"
      ],
      "skills": ["skills/commit"]
    }
  ]
}
```

Omit a resource type to load all of it. Use an empty array to load none.

## Extensions

| Extension | Description |
| --- | --- |
| [Leader Key](extensions/leader-key) | `Ctrl+X` command palette for sessions, models, thinking levels, labels, and extension commands. |
| [Chat to Markdown](extensions/chat-to-md) | Save the last assistant response under `ai-artifacts/chat/` with `/chat-to-md` or `Ctrl+X`, then `w`. |
| [Code Review](extensions/review) | `/review` workflows for pull requests, branches, commits, and uncommitted changes. |
| [Pi Telescope](extensions/pi-telescope) | Native fuzzy finder for sessions, files, commands, and other providers. |
| [Custom Footer](extensions/custom-footer) | Core session line plus one bounded prioritized extension-status line. |
| [Startup Screen](extensions/startup-screen) | Centred PI wordmark coloured by the active theme, with a responsive compact fallback. |
| [Tool Presentation](extensions/tool-presentation) | Tidy compact cards for built-in and extension tools, with lazy highlighted edit/write details and `/chill` mode. |
| [Permissions](extensions/permissions) | Switchable `yolo`, `safe`, and `read-only` command policies. |
| [Session Query](extensions/session-query) | Ask focused questions about previous Pi session files. |
| [Nexus Remind](extensions/nexus-remind) | Receives scheduled `nexus remind` reminders over a private per-session socket, only while Pi is idle. |
| [Session Store](extensions/session-store) | Search indexed session history with `/search`. |
| [Session Snap](extensions/session-snap) | Review, archive, restore, and remove old sessions. |
| [Handoff](extensions/handoff) | Transfer compacted context to a fresh Pi session. |
| [Split Fork](extensions/split-fork) | Fork the current session into a tmux, cmux, or Herdr split or tab. |
| [Ask User](extensions/ask-user-question) | Structured single- or multi-select questions with an interactive Pi UI. |
| [cmux](extensions/cmux) | Notifications, status, browser, and workspace integration for cmux. |

### Leader Key

Press `Ctrl+X` to open the palette. Actions are grouped by single-character
keys and include model switching, favourite models, thinking level, session
operations, labels, extension commands, and workflow shortcuts.

In the main palette and searchable pickers, press `Ctrl+J` or `Ctrl+K` to move
down or up. Press `Ctrl+H` to collapse or go back. Press `Ctrl+L` to expand or
enter the highlighted item. The existing arrow, `Tab`, `Enter`, `Shift+Enter`,
`Backspace`, and `Escape` controls still work.

The Scoped Models picker reads `model-catalog.json` from the Pi agent directory.
When entries have a `tier`, the picker groups them under Workhorse, Frontier,
and Budget. Entries without a tier go under Other. Catalogs with no tiers
still show provider headers.

Press `Ctrl+X`, then `k` to open the skills palette. Skills are grouped by the
single `metadata.category` value in `SKILL.md`; missing or unknown categories
appear under `Other`. Display labels omit the `skill:` command prefix. Search
matches skill names, descriptions, category IDs, and category labels. `Enter`
stages the selected skill command; `Shift+Enter`
opens its `SKILL.md` in `$VISUAL` or `$EDITOR`. The editor opens in a modal Herdr
popup when available, otherwise a tmux split, then a new terminal window. The
bundled Herdr pane links itself on first use.

Press `Ctrl+X`, then `t` to open the writing-style palette. It includes only
skills whose frontmatter sets `metadata.category` to `writing-style`. Names omit
the `skill:` command prefix. Search, description expansion, staging with
`Enter`, and opening `SKILL.md` with `Shift+Enter` match the full skills palette.

### Chat to Markdown

Run `/chat-to-md` or press `Ctrl+X`, then `w`. The extension writes the last
textual assistant response from the active session branch to the current Git
repository's `ai-artifacts/chat/` directory. Files use
`YYYY-MM-DD-<response-slug>.md`; repeated saves add a numeric suffix instead of
overwriting an existing note.

### Permissions

Use `/mode` to switch policy:

- `yolo` allows every command.
- `safe` applies rules and asks about unknown shell commands.
- `read-only` blocks repository and home-directory writes.

Rules merge from project `.agents/permissions.json`, global
`~/.pi/agent/permissions.json`, and built-ins.

### Startup screen

The startup screen replaces only Pi's built-in header. It centres a PI wordmark,
uses active theme roles for its colour sweep, shows the current path, and falls
back to a compact π mark when the terminal is narrower than the full logo.

### Compact tools and footer

Tool Presentation is the sole owner of Pi's `read`, `bash`, `edit`, `write`,
`grep`, `find`, and `ls` cards. Collapsed output uses vendored Tidy cards;
expanded edit/write results lazily render highlighted diffs. `/tidy` controls
layout, icons, and optional pi-fff integration. Remove any separately installed
`@mobrienv/pi-tidy-tools` package to avoid ownership conflicts.

On Pi 1.0.4 or newer, Tidy also registers one `registerToolRenderer` resolver.
It draws cards for tools from other extensions (memory, session, cmux, web,
subagents, MCP and others). Unknown tools and a disabled Tidy fall through to
their own renderers. Other packages carry no card code. See
[the spec](../../ai-artifacts/specs/tool-cards.md).

`/chill` toggles chill mode for the current session. New sessions start with it
on. Set `"chill": false` in `~/.pi/agent/pi-tidy-tools.json` to start with it off. Finished
calls fold into one `Worked · <count> tools · <duration>` line, and only the
running call keeps its card. `Ctrl+O` shows everything.

When `@iurysza/pi-cursor-sdk` is also installed, built-in-equivalent Cursor
activity uses these same cards. Recorded results are consumed once through a
versioned callback protocol; missing or duplicate replay state fails before any
built-in executor runs.

On `main`, the footer shows `󱂵`, the home-relative path to the nearest loaded
`AGENTS.md` folder, and `󰘬` instead of the branch name. On other branches,
`󰘬 branch-name` replaces the folder. Without a branch, it shows the folder only.
Next comes `󱜙` for the model and thinking level, followed by a four-cell
context gauge and maximum window size. On narrow terminals, the instruction
path drops whole parent folders, such as `…/agents`, while its icon stays.
The final folder name is never cut; the folder segment hides if even the name
cannot fit. Long branch names truncate with an ellipsis.
The folder, branch, and folder icon use the theme's `text` colour. The context
gauge turns amber at 200k estimated tokens as an early caution, not a billing
claim. In the final 10% before automatic compaction, its maximum-window label
switches to estimated tokens remaining, such as `16k left`. The threshold is
window size minus Pi's configured response reserve, including per-model
overrides on Pi versions that support them. Saved settings refresh before each
prompt. The countdown stays hidden when compaction is disabled or usage is
unknown. The folder resolves from Pi's loaded system prompt on startup and
reload, then refreshes from structured context files before each turn. If no
ancestor `AGENTS.md` is loaded, it shows `no AGENTS.md`.
Line two shows token quota, voice and MCP status, then temporary statuses
and compact response age, such as `◷ 7m ago`. The age restores from the active
session branch after reload or navigation, stays visible during the next turn,
and resets when that turn ends. New sessions have no age until a response ends.
Empty statuses disappear. Optional metadata sorts slots by
priority; `placement: "core"` keeps a slot on line one after context usage.
`placement: "context"` attaches a slot directly to the context label with two
spaces, before any core slots. The cache predictor uses this for its amber
`󱘿` warning, without extra text or another separator.
Unregistered statuses remain at priority zero. Only the highest-priority slot
may truncate.

### Review

`/review` can inspect a GitHub pull request, compare against a base branch,
review uncommitted changes, inspect one commit, or follow custom instructions.
Projects can add `REVIEW_GUIDELINES.md`.

### Session workflows

- `/snap` reviews old sessions before archiving or deleting them.
- `/archive` browses archived sessions for restore or permanent removal.
- `/handoff [--tab|--split] <goal>` starts a fresh session with compacted context. `/handoff settings` sets the default placement, model and contents.
- `/compact-model` shows the compaction models and background summary. `/compact-model prepare` writes the summary now, and `/compact-model settings` opens the settings.
- `/split-fork [--tab]` forks into Herdr, tmux, or cmux.
- `/search` searches the local session index.

Multiplexer integrations stay quiet when their host application is absent.

## Skills

| Skill | Description |
| --- | --- |
| [commit](skills/commit) | Create concise Conventional Commit messages from the current diff. |
| [github](skills/github) | Work with issues, pull requests, and CI through `gh`. |
| [pr-review-comments](skills/pr-review-comments) | Triage and resolve pull-request review comments. |
| [visit-webpage](skills/visit-webpage) | Extract readable Markdown or download an image from a URL. |
| [web-search](skills/web-search) | Search the web through Jina without opening a browser. |

## Theme

[Catppuccin Mocha](themes/catppuccin-mocha.json) provides a dark Pi theme based
on the [Catppuccin](https://github.com/catppuccin/catppuccin) palette.

## Requirements

- Pi
- Node.js 22.19 or newer
- Optional host tools only for their matching integrations: `gh`, Herdr, tmux,
  or cmux

## License

MIT © 2025 tomsej, © 2026 Iury Souza. This package derives from
[tomsej/pi-ext](https://github.com/tomsej/pi-ext); component attribution remains
in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).