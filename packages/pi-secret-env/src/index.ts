import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import path from "node:path";

import { isEnvDumpCommand } from "./env-dump.ts";
import { parseEnvFile, parseShellEnvFile } from "./parse.ts";
import { collectSecretEnv, createRedactor, mergeSecrets, redactSecrets } from "./redact.ts";
import type { SecretMap } from "./redact.ts";

export { isEnvDumpCommand, parseEnvFile, parseShellEnvFile, redactSecrets };

// `.config/ai` covers the whole directory. Bare file names catch relative access
// such as `cd ~/.config/zsh && cat <file>`, in any home and with or without `~`.
const BLOCKED_MARKERS = [".config/ai", "secrets.env", ".secrets.zsh", "cursor-session.env"];

/**
 * Only the shared AI file is injected. pi-token-tank loads first and deletes
 * CURSOR_SESSION_TOKEN from process.env so child processes never inherit it;
 * injecting the other files would put it back.
 */
export function loadSecretFiles(home: string = homedir()): {
  injected: Record<string, string>;
  redactOnly: SecretMap;
} {
  const config = path.join(home, ".config");
  return {
    injected: parseEnvFile(path.join(config, "ai", "secrets.env")),
    redactOnly: mergeSecrets(
      parseShellEnvFile(path.join(config, "zsh", ".secrets.zsh")),
      parseEnvFile(path.join(config, "pi", "cursor-session.env")),
    ),
  };
}

export function isSecretsPath(str: string): boolean {
  if (!str || typeof str !== "string") return false;
  return BLOCKED_MARKERS.some((marker) => str.includes(marker));
}

/**
 * @param secrets values to inject into Pi and user shell commands, and to redact
 * @param redactOnly further values to redact, never injected
 */
export function registerSecretEnv(
  pi: ExtensionAPI,
  secrets: Record<string, string>,
  redactOnly: SecretMap = {},
) {
  // Read inherited values before the merge below can overwrite them.
  const redact = createRedactor(mergeSecrets(collectSecretEnv(process.env), redactOnly, secrets));

  // Inject into process.env so Pi providers and other extensions can use keys
  Object.assign(process.env, secrets);

  // Block tool calls that touch secret files or dump env
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName === "bash") {
      const cmd = (event.input as { command: string }).command;
      if (isEnvDumpCommand(cmd)) {
        if (ctx.hasUI) ctx.ui.notify("Blocked env dump command", "warning");
        return { block: true, reason: "Env dump blocked for security" };
      }
      if (isSecretsPath(cmd)) {
        if (ctx.hasUI) ctx.ui.notify("Blocked secret file access", "warning");
        return { block: true, reason: "Access to secrets file blocked" };
      }
    }

    if (["read", "grep", "find", "ls", "write", "edit"].includes(event.toolName)) {
      const input = event.input as Record<string, unknown>;
      const target =
        (input.path as string) ||
        (input.pattern as string) ||
        (input.filePath as string) ||
        "";
      if (isSecretsPath(target)) {
        if (ctx.hasUI) ctx.ui.notify("Blocked secret file access", "warning");
        return { block: true, reason: "Access to secrets file blocked" };
      }
    }
  });

  // Redact secret values from final tool results without owning any tools.
  pi.on("tool_result", async (event) => {
    let changed = false;
    const content = event.content.map((item: any) => {
      if (item?.type !== "text" || typeof item.text !== "string") return item;
      const text = redact(item.text);
      if (text === item.text) return item;
      changed = true;
      return { ...item, text };
    });

    return changed ? { content } : undefined;
  });

  // Inject secrets into user ! / !! commands
  pi.on("user_bash", (_event) => {
    const local = createLocalBashOperations();
    return {
      operations: {
        exec(command, cwd, options) {
          return local.exec(command, cwd, {
            ...options,
            env: { ...options?.env, ...secrets },
          });
        },
      },
    };
  });
}

export default function secretEnvExtension(pi: ExtensionAPI) {
  const { injected, redactOnly } = loadSecretFiles();
  registerSecretEnv(pi, injected, redactOnly);
}
