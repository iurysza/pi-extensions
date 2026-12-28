# Native herdr-ctl

`packages/herdr-ui/blood` is `herdr-ctl` in Blood 0.0.23. It does what `herdr-ctl.mjs` at `c49f910` does, byte for byte, apart from the differences below. The JavaScript stays as the fallback.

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

## Differences from the JavaScript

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

**Known gap:** the JavaScript still deletes an hour-old refs file. Where both versions share a terminal, it can restart the numbers for both.

## Tests

```sh
packages/herdr-ui/scripts/build-herdr-ctl.sh
(cd packages/herdr-ui/blood && blood check && blood test)
npm test --workspace @iurysza/herdr-ui
node packages/herdr-ui/tests/parity/bench.mjs
```

`tests/parity/golden.json` is what the JavaScript did. `record.mjs` writes it again, and refuses a `herdr-ctl.mjs` or `shot.mjs` that isn't the frozen one. Without a native build, the parity tests are skipped.
