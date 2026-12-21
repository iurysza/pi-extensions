# Adding Extensions

1. Create `extensions/<name>/<name>.ts` (or `index.ts` for multi-file extensions)
2. Add the entry point to `pi.extensions` in `package.json`
3. If the extension has npm dependencies, add a `package.json` in its directory and run `npm install`

4. If it adds a tool or injects chat messages or notices, add a matching tidy card spec or renderer in `extensions/tool-presentation/tidy` so it does not render as raw boilerplate.

Skills go in `skills/<name>/SKILL.md`, themes in `themes/*.json`, prompts in `prompts/*.md`.
