# Leader Key menus

In the main Pi editor, Ctrl+Shift+S copies the current draft to the system clipboard and clears the editor only after a successful copy. Paste to restore it. This is a single clipboard slot: another copy replaces the draft. Empty input and copy failures leave the editor unchanged. Ctrl+S keeps its built-in meaning in Pi's model, thinking, and session pickers. Only text is copied, not attachments.

`Ctrl+X` opens the home menu. `e` keeps the searchable Extensions command picker. `o` opens More when an extension contributes a menu or home entries are placed there. Team and Voice remain at the root with `g` and `v`.

## Shrink a session

`Ctrl+X`, then `s` opens Session: `n` new, `s` resume, `t` tree, `f` fork and `c` Compaction. Compaction holds every way to shrink a session:

| Key | Action | With Shift |
| --- | --- | --- |
| `c` | Run `/compact` now | Put `/compact ` in the editor, so you can type what to focus on |
| `h` | Put `/handoff ` in the editor | Use the other placement: `--tab`, or `--split` when tab is the default |
| `v` | Run `/pi-vcc`. Shown only when that command is installed | |
| `p` | Write the background summary now | |
| `s` | Show models, thresholds and background state | |
| `o` | Open the compaction settings | |
| `d` | Open the handoff settings | |

`p`, `s`, `o` and `d` leave the draft in the editor alone.

The settings are one overlay with a Compaction and a Handoff tab. `/compact-model settings` and `/handoff settings` open it too. Up, Down, `j`, `k`, Ctrl+J and Ctrl+K move between rows. Left, Right and Tab switch tabs. Enter or Space changes a value, and Escape, Ctrl+C or Ctrl+H closes. Each change is saved at once.

Changes go to `pi-compaction-model.json` and `pi-handoff.json` in Pi's agent folder, so `agents2 apply` does not overwrite them. For compaction, the order is `settings.json`, then your changes, then a trusted project's `.pi/settings.json`; the last one wins.

Summary prompt, on the Compaction tab, chooses the instructions for the summary:

| Choice | Use it for |
| --- | --- |
| Pi default | Pi's built-in summary with a few extra rules |
| Factory anchored | Long sessions: five fixed sections, updated in place at each compaction |
| Claude 9-section | A thorough checkpoint that lists every user message |
| Codex handoff | A tight engineering handoff |
| Debug & forensics | Exact errors, repro commands and ruled-out causes |
| Lead & multi-agent | Workers, branches, cards, threads and approvals |
| Lean & compact | A checkpoint under 600 words |
| Edit custom prompt… | Your own text. The editor starts with the current custom prompt or preset, so you can adapt a preset |
| Set prompt file path… | A prompt kept in a file |

## Select a skill

`/` is for commands and `$` is for skills. Typing `$` at the start of a message lists skills; picking one inserts `$name `. On send, `$name request` becomes `/skill:name request`. Text that does not name a skill, such as `$HOME`, is sent as typed. Skills and Writing style in this menu insert the same `$name` tag before the current draft, and selecting another skill replaces only that tag. For example, selecting `pr-review` while editing `Review this diff` yields `$pr-review Review this diff`.

On interactive submission, Leader Key checks that the skill still exists and translates the tag into Pi's native `/skill:pr-review` command. An unknown tag stays in the editor with a warning. A valid tag can be sent without a request; Pi then loads the skill and starts a model turn. Typed `/skill:name` commands still work. The tag is editable text, not a styled editor component.

## Tag an agent

Inside Herdr, `@` lists live agents first, then files. Typing after `@` matches an agent's name, address, title, space, project, worktree, folder, parent, role, harness or status. Picking one inserts `@Knowledge Base - t336 ` at the cursor. `Ctrl+X`, then `t` opens the same list as a searchable picker, and there the search can contain spaces. Shells, finished terminals and the current agent are not listed.

On send, the message stays as typed. `agent-tag.ts` runs `hc get` for each tag and adds a hidden `herdr-tagged-agents` message with the agent's role, folder, harness and status, and the `hc` commands to read, message and wait on it. It is stored in the session with `display: false`, so it needs no tidy card. A prompt without tags runs nothing.

A message queued while Pi is working does not start a new run, so it gets no hidden block. The model still sees the name and address in the tag.

The tag format is shared with Pilot. `extractAgentTags` also reads Pilot's longer form, `@Knowledge Base - t336 [Herdr agent: ...]`. Agents come from `hc ls --json`, cached for 4 seconds and refreshed in the background. Without `HC_TERMINAL_ID` or `hc`, `@` lists only files.

## Register an extension menu

Other extensions contribute without importing Leader Key. Register each slash command with `pi.registerCommand`, then listen for `command-menu:collect:v1`:

```ts
pi.events.on("command-menu:collect:v1", (data) => {
	if (!data || typeof data !== "object" || (data as { version?: unknown }).version !== 1) return;
	const request = data as { version: 1; add(group: unknown): void };
	request.add({
		id: "example-tools",
		key: "z",
		label: "Tools",
		items: [
			{ key: "b", label: "Browse", items: [
				{ key: "o", label: "Open tools", command: { name: "tools-open", args: "recent" } },
			] },
		],
	});
});
```

This appears at `Ctrl+X → o More → z Tools → b Browse → o Open tools`. A group can contain command items or further groups. The handler must call `add` synchronously. Leader Key closes collection when the event returns. Subscribe when your extension loads. Pi clears extension listeners on reload; call the returned disposer if you stop contributing before reload. Each palette open starts a fresh collection.

`id` is a nonempty unique string. Keys are distinct lowercase letters among siblings; labels must be nonempty. `command.name` must name an available extension command and contain only letters, digits, `:`, `.`, `_`, or `-`, starting with a letter or digit. Optional `args` cannot contain newlines. Leader Key rejects invalid groups, duplicate IDs, occupied keys, duplicate sibling keys, cycles, and missing commands with a warning. A command removed after opening the palette is not invoked.

The command runs through Pi's native slash-command dispatcher after the overlay closes. This needs Pi 0.85.1 or newer for `sendUserMessage(..., { expandPromptTemplates: true })`. It does not edit the user's prompt. Only the IDs in `ROOT_EXTENSION_MENU_IDS` in `index.ts` bypass More; other registered menus use More by default.

## Rearrange the home menu

Edit `HOME_GROUPS` in `index.ts` to move existing home entries by their shortcut keys. The action code stays where it is. For example:

```ts
const HOME_GROUPS = [
	{ key: "b", label: "Build", children: ["c", "r"] },
	{ key: "o", label: "More", children: ["b"] },
];
```

This puts Spec and Review under Build, then puts Build under More. Entries move in the order listed. A child key must identify exactly one entry at its current level. A new group key cannot already be used at that level. Leave `o` for More so extension menus can join it. `groupEntries` in `layout.ts` also works on any group's `items` when rearranging a nested menu directly.

Inside the overlay, a letter enters a group or runs an action. Enter and Ctrl+L select the highlighted entry. Ctrl+H, Backspace, and Escape go back one level; at home they close the overlay. Tab expands an expandable action at any level.
