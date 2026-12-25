# pi-secret-env

Load shared credentials into Pi without handing the agent an easy way to read
or print them. Secret Env reads a local env file, injects its values into Pi and
user shell commands, then blocks direct access and redacts final tool output.

## Install

```bash
pi install npm:@iurysza/pi-secret-env
```

Restart Pi or run `/reload` after installation.

## Setup

Create `~/.config/ai/secrets.env` with mode `600`:

```env
OPENAI_API_KEY="..."
OTHER_KEY=value
# comments are allowed
```

The extension accepts normal `KEY=value` entries and quoted values. A missing
or unreadable file changes nothing: Pi continues normally.

It also reads these optional files, only to redact their values. It never
injects them into Pi or shell commands:

| File | Format |
| --- | --- |
| `~/.config/zsh/.secrets.zsh` | Shell assignments, with or without `export`. Never executed: values that need expansion (`$VAR`, `$(cmd)`) are skipped. |
| `~/.config/pi/cursor-session.env` | Same as `secrets.env`. |

Values from `secrets.env` replace variables that Pi inherited.

## Protection

Secret Env:

- blocks shell and file tool calls that name a secret file;
- blocks commands that print the environment, such as `env`, `printenv`,
  `export -p`, `set`, `ps -E` and `ps eww`, also inside pipelines, command
  chains, substitutions and `sh -c`;
- redacts loaded values, and the values of inherited variables with secret-like
  names (`*_TOKEN`, `*_API_KEY`, `JIRA_*` and similar), from final text tool
  results. Values shorter than 6 characters are only redacted as `KEY=value`;
- redacts secret-like `KEY=value` pairs, URL query credentials and `Bearer`
  tokens, even when the value is unknown; and
- makes `secrets.env` values available to Pi and user `!` or `!!` commands.

This is a guardrail, not a sandbox. Streaming or partial renderers can expose
output before final-result redaction runs. Never ask a tool to print a
credential, and do not put secrets in project files or command-line arguments.

## Requirements

- Pi
- Node.js 22.19 or newer

## License

MIT