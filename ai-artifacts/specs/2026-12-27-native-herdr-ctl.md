# Native herdr-ctl

`packages/herdr-ui/blood` is `herdr-ctl`, in Blood 0.0.23. It is the only version. It replaced `herdr-ctl.mjs` and `shot.mjs` (last at `d78dea7`) and matches them byte for byte, apart from the differences below.

Pi's `herdr_ui` tool stays in TypeScript and starts the program: `HERDR_CTL_BIN`, else `herdr-ctl` on `PATH`, if `--version --json` says contract 1. Otherwise the call fails with the build command. A command that fails is never sent again, because it may have been done. `pi-shot-bridge.mjs` keeps the limit of six shots a session and puts the picture in the reply.

## How a call goes

It writes one JSON line to `<app home>/herdr-app.sock` and reads one back. Mods answer through files in `$TMPDIR/herdr-ctl-<uid>/`, as before.

- `HERDR_APP_BIN` makes it use that command for everything.
- A `status` without an `overlays` list, or an `ls` without a `spaces` list, is asked for once more through `herdr-app`. The rest of that run uses the command too.
- An act is never sent twice.
- The client does not close its side after writing. The app's own client doesn't either.

## Modules

| File | Job |
| --- | --- |
| `main.blood`, `args.blood`, `show.blood` | Commands, flags, output |
| `app.blood` | Every request, over the socket or the command, and signals |
| `folder.blood`, `refs.blood` | Private folder, locks, ref numbers |
| `surface.blood`, `act.blood`, `pilot.blood`, `here.blood` | What each verb does |
| `shot.blood`, `pixels.blood`, `os.blood` | Region shots, PNG and BMP, the account's home |
| `json.blood`, `text.blood` | JavaScript's rules for JSON, numbers and text |

## Differences from the JavaScript it replaced

| ID | Native |
| --- | --- |
| D1 | A ref number is never reused, however old. The JavaScript starts again at `@e1` after an hour, so an old ref can act on another control |
| D2 | `--help`, `-h` and `--version` work, except in a batch line |
| D3 | A `status` that doesn't say what covers the window is refused |
| D4 | A malformed answer from a mod is named |
| D5 | Bad quoting in a batch line is `invalid_request`, exit 2 |
| D6 | SIGINT, SIGTERM and SIGHUP withdraw an act and clean up |
| D7 | A stuck app can't hold an act past its timeout |
| D8 | `here` uses the same transport as the rest |
| D9 | Half a surrogate pair becomes U+FFFD |
| D10 | When `status` and `ls` both fail, `status` is named |
| D11 | One retry through the command, as above |

`shot` also refuses the live window when the account's home can't be read, compares folders by inode, and refuses `--with-snap` for a region without one before it asks the app anything. `--bridge <hash|none>` is for `pi-shot-bridge.mjs`.

Two smaller ones. When `status` or `ls` fails, a snap stops at once and may cut the other read short; the output is the same. When an act is done but its new ref can't be saved, the act is still reported as done, with the old ref, which is then stale.

## Tests

```sh
packages/herdr-ui/scripts/build-herdr-ctl.sh
(cd packages/herdr-ui/blood && blood check && blood test)
npm test --workspace @iurysza/herdr-ui
node packages/herdr-ui/tests/parity/bench.mjs
```

`tests/parity/golden.json` was recorded from the JavaScript. After a wanted change in output, `node tests/parity/record.mjs` writes it again from the build and names the cases that changed. Without a build, the tests that need the program are skipped, as in CI.
