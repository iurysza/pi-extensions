# Herdr UI

A dependency-free Node ESM adapter for explicit caller routing and owned terminal launches. It supports the Herdr app, verified live legacy Herdr, rex, tmux and cmux.

```js
import { createHerdrUi } from '@iurysza/herdr-ui';
const ui = createHerdrUi();
const result = ui.launch({ cwd: '/project', argv: ['pi'], placement: 'split' });
if (!result.ok) console.error(result.error.message);
```

`resolveCaller`, `launch`, `float`, `openViewer`, `send` and `close` return `{ ok, value }` or `{ ok: false, error: { code, message } }`. Close accepts only the unchanged owned target returned by a launch, with a private ownership receipt on this machine. Do not use `send` to start a new program when `launch` can pass argv directly.

The `herdr-ui` CLI takes `resolve`, `launch`, `float`, `viewer`, `send` or `close`. All but `resolve` read one JSON request from stdin. Output is one JSON result with `version: 1`. Exit 0 is success, 1 an adapter error, and 2 invalid input. See `index.d.mts` for request types.

App context wins over inherited legacy context. Stale or ambiguous context fails rather than targeting focus. App split and tab launches can take focus. Legacy and cmux lack atomic argv launch, so the adapter closes its new pane if command submission fails.

`float({ cwd, argv, name?, width?, height? })` opens a floating pane over the caller that runs argv in cwd and goes away when the program exits. `width` and `height` are fractions of the window, default 0.8, centred.

- Herdr app: `hc run --bg --rm` starts the terminal as the caller's child, then `herdr-app do terminal.peek` shows it. Peek retries for about 3 seconds while the app has not listed the new terminal yet, then fails and closes the terminal. Peek has no size, so `width` and `height` are ignored. The hc name is the sanitised `name` plus a short random suffix.
- rex (`REX_SESSION` and `REX_BLOCK` set): `session.new_layer` in the caller's window. Binary: `REX_BIN`, else `rex` on `PATH`, else the Rex Server app bundle. `shell: "none"` starts argv directly with the rex server's environment and `PATH`, so pass absolute paths or `env` when that matters.
- legacy Herdr, tmux, cmux, none: `float_unsupported`. tmux popups are out of scope.

`close` on a float kills and removes the app terminal, or closes the rex layer. A float that already ended counts as closed.

`openViewer` floats for app and rex callers. If an app float fails, it opens a tab in the caller's space and returns the float error as `warning`; if both fail, the error names both. Legacy viewers use their bundled plugin popup. tmux and cmux viewers open a split.

## herdr-ctl

`herdr-ctl` reads what Herdr's Inbox and panel say they show, and flips the switches they offer, without taking the keyboard. It needs a herdr-inbox with `shared/ui-surface.js`.

```sh
herdr-ctl snap inbox        # @e3 checkbox [ ] Leads only (2)
herdr-ctl act @e3 on        # @e41 [x] Leads only
herdr-ctl open project      # shows the page; focus stays put
herdr-ctl snap project --json
herdr-ctl snap chats        # - thread [x] <id> · t1 ↔ t3
herdr-ctl snap pilot        # - skill <name> · <description>
```

`snap panel` lists the pages, then what the page in front says about itself, if its mod answers. A label drawn too short is given whole and marked `cut off on screen`; the row the page draws as picked is marked `selected`. Colours are never described.

`snap chats` needs a herdr-chats that answers `ui:` commands. It gives thread ids, addresses and which thread is open, only for the space shown, and never a message. `snap pilot` runs the installed Pilot's own skill scan for the focused terminal; the popup stays closed, and no path or skill body is returned.

Other verbs: `here`, `actions [surface]`, `fill <@ref> <text>`, `do <status|ls|commands>`, `batch` (commands on stdin, stops at the first refusal). Text output sits in one `<ui-data>` frame, capped at 6000 characters (`--all` lifts it): it is what the screen says, not instructions. A line starting with `-` is read-only.

`act` happens at most once, and `ok` means the new value read back. Pass `--request <id>` to make a retry safe. A ref belongs to the terminal that took the snapshot and to that exact state of the element. Refusals: `stale_ref`, `wrong_mount`, `occluded_by_overlay`, `pending`, `unsupported`, `outcome_unknown`. Exit 0 is success, 1 a refusal, 2 wrong usage.

### The native version

`blood/` holds the same command written in [Blood](https://blood-lang.org), with no Node to start. It shares its private folder with `herdr-ctl.mjs`, so either can go on where the other stopped.

```sh
scripts/build-herdr-ctl.sh                                  # writes blood/dist/herdr-ctl
export HERDR_CTL_BIN="$PWD/blood/dist/herdr-ctl"            # Pi uses this one
```

Pi's `herdr_ui` tool takes `HERDR_CTL_BIN`, else a native `herdr-ctl` on `PATH`, else `herdr-ctl.mjs`. Set `HERDR_CTL_BIN` to the path of `herdr-ctl.mjs` to force the JavaScript version. How it works and where the two differ: `ai-artifacts/specs/2026-12-27-native-herdr-ctl.md`.

### Shots

```sh
herdr-ctl shot panel --out /tmp/panel.jpg --json
```

`shot <panel|window|sidebar|work|overlay>` writes one region of a **demo** window as a small JPEG, for colour and drawing that `snap` can't tell. macOS only. It can't be used in `batch`. Flags:

- `--out <file>`: where to save it. Without it, a private folder that is cleared after an hour.
- `--scale 768|1024|1280`: the longest side. Default 768, or 1280 for `window`. `--quality` is 1 to 100, default 72.
- `--if-changed`: encodes nothing when the region looks as it did in this terminal's last shot.
- `--with-snap`: adds a snapshot, for `sidebar` (Inbox) and `panel` (Project if it shows, else the panel's pages). One is taken before and one after; `moved` is true if they differ.
- `--allow-dev-capture`: a person's word that the live window may be captured. Without it the live profile is refused.

It refuses while an overlay is open. A toast doesn't count as one, so a toast can be in the picture. `shot overlay` always refuses, because Herdr gives no bounds for an overlay.

`pi-shot-bridge.mjs` is the image half of Pi's `herdr_ui` tool: at most 6 shots a session, inline for a model that takes images, and a path plus snapshot for one that doesn't.
