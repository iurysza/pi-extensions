# Skill conflicts

## Purpose

Replace repetitive diagnostics for identical copies of Iury's own skills with
one expandable TUI row. Keep genuine warnings and errors visible. The extension
changes presentation, not skill discovery, precedence, commands, or prompt content.

Implementation: `packages/pi-ext/extensions/skill-conflicts/index.ts`.
Host target: Pi 1.5.0. No Pi core, source, installation, or configuration files
are changed by the extension.

## Eligibility

A diagnostic moves into the row only when all these conditions hold:

- Its type is `collision`, with a structured collision payload.
- The payload's `resourceType` is `skill`.
- Its name appears in the explicit owned catalog below.
- At least one of the chosen or skipped absolute paths is lexically inside
  `getAgentDir()/skills` or the standard `~/.agents/skills` directory.
- Both `SKILL.md` files can be read, and their bytes are identical. Sibling
  scripts and reference files are not compared.

The explicit catalog defines which names belong to the collection. Arbitrary
matching names, package labels, or project directories do not qualify. Both paths may be symlinks.
The lexical directory check happens before reading; resolving symlinks must not
exclude global links into the source collection. Directory boundaries exclude
lookalike prefixes and paths that traverse outside the global directory.

Unknown names, missing payloads, other resource types, differing content,
unreadable files, warnings, and errors retain their original diagnostics.
Identical same-name project copies alone do not qualify.

### Owned catalog

The approved catalog from `iurysza/agent-skills` is:

- `audio-transcribe`
- `better-ui`
- `brainstorming`
- `bro`
- `chatgpt-imagegen`
- `coding-standards`
- `deslopify`
- `domain-modeling`
- `gemini-tts`
- `goal`
- `readback`
- `rephrase`
- `reply-bro`
- `setup-goal`
- `skill-cleaner`
- `strunk-writing-quality`
- `tech-spec`
- `technical-writing`
- `tool-install`
- `type-breakdown`

## Runtime boundary

Pi has no diagnostic presentation hook. The extension temporarily wraps
`DefaultResourceLoader.prototype.getSkills` during its factory call, because
Pi reads skills before `session_start`. Until startup confirms `ctx.mode ===
"tui"`, the wrapper remembers the latest result and returns it unchanged.
RPC, JSON, print, and unknown modes remain unchanged.

After TUI startup, the remembered result supplies the initial row. Subsequent
getter calls return a shallow result copy with eligible collisions removed
from a new diagnostics array, and refresh the row as needed. The underlying
arrays, diagnostic objects, skills array, and skill objects remain untouched.
Already-returned pre-start results also remain untouched. Other warnings and
errors stay in Pi's normal output. Selection or presentation failures return
the original result.

A shared symbol on the prototype prevents stacked hooks across factory reloads.
Only the current owner can dispose the hook. Shutdown restores the original
getter if this wrapper is still outermost. If another extension has wrapped it,
shutdown leaves that wrapper intact and makes the enclosed hook inert; reload
reuses that hook. No timers, network calls, session entries, or model messages
are created.

## Interaction

The only widget sits above the editor and starts as `▸ Skill conflicts · N`.
It appears only when there are eligible collisions. Expansion shows each name
and the full `Chosen:` and `Skipped:` paths, wrapped to the terminal width.
Terminal control characters are removed from display strings only.

- `/skill-conflicts` toggles the row, or reports that no eligible conflicts exist.
- Global tool expansion changes (`Ctrl+O`) update expansion during rendering.
  A local command or click can override it until the next global change.
- A normalized primary-button click on the header toggles the row without
  taking keyboard focus. Other mouse events are ignored. Mouse interaction
  requires fullscreen mode; the command also works in regular TUI mode.

Rendering reads the active theme each time, so invalidation uses current colours.
Command and click changes call the widget factory's `tui.requestRender`.

## Verification

`packages/pi-ext/tests/skill-conflicts/skill-conflicts.test.mjs` uses `node:test`
and `tsx`, real `DefaultResourceLoader` fixtures with in-memory settings, and
small UI doubles. It covers the catalog, byte comparison, lexical boundaries,
symlinks, genuine diagnostics, immutability, modes, lifecycle restoration,
reload cooperation, global and local expansion, narrow widths, theme changes,
getter refreshes, and fail-open behavior. The doubles expose no model or session
write APIs.

Run from `packages/pi-ext`:

```sh
node --import tsx --test tests/skill-conflicts/skill-conflicts.test.mjs
npm run typecheck
```
