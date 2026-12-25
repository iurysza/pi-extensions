import { readFileSync } from "node:fs";

function readText(filePath: string): string {
  try {
    return readFileSync(filePath, "utf-8");
  } catch {
    // A missing or unreadable file means no secrets, not a broken Pi.
    return "";
  }
}

/** Parse dotenv `KEY=value` lines. Unquoted values run to the end of the line. */
export function parseEnvFile(filePath: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readText(filePath).split("\n")) {
    const trimmed = line.trim().replace(/^export\s+/, "");
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.startsWith("$'")) {
      value = readShellWord(value, 0).value ?? value;
    } else if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key) env[key] = value;
  }
  return env;
}

/**
 * Parse literal assignments from a shell file. Nothing is executed: values that
 * need expansion (`$VAR`, `$(cmd)`, backticks) and arrays are skipped, because
 * injecting their unexpanded text would be wrong.
 */
export function parseShellEnvFile(filePath: string): Record<string, string> {
  const env: Record<string, string> = {};
  const text = readText(filePath).replace(/\r\n/g, "\n");
  const lineStart =
    /^[ \t]*(?:(?:export|typeset|declare)[ \t]+(?:-\w+[ \t]+)*)?(?=[A-Za-z_]\w*=)/gm;
  const assignment = /[ \t]*([A-Za-z_]\w*)=/y;

  while (lineStart.exec(text)) {
    assignment.lastIndex = lineStart.lastIndex;
    let end = lineStart.lastIndex;
    // One line can hold several assignments: `export A=1 B=2`.
    for (let match = assignment.exec(text); match; match = assignment.exec(text)) {
      const word = readShellWord(text, assignment.lastIndex);
      if (word.value !== undefined) env[match[1]] = word.value;
      end = word.end;
      assignment.lastIndex = end;
    }
    lineStart.lastIndex = end;
  }
  return env;
}

const ANSI_C_ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

function decodeAnsiC(body: string): string {
  return body.replace(
    /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|([\s\S]))/g,
    (_match, hex, short, long, octal, char) => {
      const code = hex ?? short ?? long;
      if (code !== undefined) {
        const point = parseInt(code, 16);
        return point <= 0x10ffff ? String.fromCodePoint(point) : "";
      }
      if (octal !== undefined) return String.fromCharCode(parseInt(octal, 8) & 0xff);
      return ANSI_C_ESCAPES[char] ?? char;
    },
  );
}

/** Read one shell word. `value` is undefined when the word is not a literal. */
function readShellWord(text: string, start: number): { value?: string; end: number } {
  let i = start;
  let value = "";
  let literal = true;
  const expands = (at: number) => text[at] === "`" || /^\$[\w{(@*#?$!-]/.test(text.slice(at, at + 2));

  while (i < text.length && !/[\s;&|<>()]/.test(text[i])) {
    const char = text[i];
    if (char === "'") {
      const close = text.indexOf("'", i + 1);
      if (close === -1) return { end: text.length };
      value += text.slice(i + 1, close);
      i = close + 1;
    } else if (char === "$" && text[i + 1] === "'") {
      let close = i + 2;
      while (close < text.length && text[close] !== "'") close += text[close] === "\\" ? 2 : 1;
      if (close >= text.length) return { end: text.length };
      value += decodeAnsiC(text.slice(i + 2, close));
      i = close + 1;
    } else if (char === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && /[$`"\\\n]/.test(text[i + 1] ?? "")) {
          if (text[i + 1] !== "\n") value += text[i + 1];
          i += 2;
          continue;
        }
        if (expands(i)) literal = false;
        value += text[i++];
      }
      if (i >= text.length) return { end: text.length };
      i++;
    } else if (char === "\\") {
      if (i + 1 < text.length && text[i + 1] !== "\n") value += text[i + 1];
      i += 2;
    } else {
      if (expands(i)) literal = false;
      value += char;
      i++;
    }
  }
  // `NAME=(...)` is an array, not a string.
  if (i === start && text[i] === "(") literal = false;
  return { value: literal ? value : undefined, end: Math.min(i, text.length) };
}
