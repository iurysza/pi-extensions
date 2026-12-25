import { isSecretName } from "./redact.ts";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const KEYWORDS = new Set(["{", "!", "if", "then", "elif", "else", "while", "until", "do", "time"]);
const WRAPPERS = new Set(["command", "builtin", "exec", "nohup", "sudo"]);
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const MAX_DEPTH = 8;

/**
 * True when any simple command in `command` prints the environment. This is a
 * guardrail for honest mistakes; result redaction is the second layer.
 */
export function isEnvDumpCommand(command: string): boolean {
  return dumps(command, 0);
}

function dumps(script: string, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  return splitCommands(script).some((words) => dumpsEnv(words, depth));
}

function dumpsEnv(input: string[], depth: number): boolean {
  let words = input;
  while (words.length && (KEYWORDS.has(words[0]) || ASSIGNMENT.test(words[0]))) {
    words = words.slice(1);
  }
  if (!words.length) return false;
  const name = words[0].slice(words[0].lastIndexOf("/") + 1);
  const args = words.slice(1);

  if (WRAPPERS.has(name)) {
    // `command -v env` only looks the name up.
    if (name === "command" && /^-\w*[vV]/.test(args[0] ?? "")) return false;
    let i = 0;
    while (args[i]?.startsWith("-")) i += name === "sudo" && /^-[ugCDhpRT]$/.test(args[i]) ? 2 : 1;
    return dumpsEnv(args.slice(i), depth);
  }
  if (SHELLS.has(name)) {
    const flag = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
    return flag !== -1 && dumps(args[flag + 1] ?? "", depth + 1);
  }

  switch (name) {
    case "eval":
      return dumps(args.join(" "), depth + 1);
    case "env":
      return envDumps(args, depth);
    case "printenv": {
      if (args.some(isInfoFlag)) return false;
      const names = args.filter((arg) => !arg.startsWith("-"));
      return names.length === 0 || names.some(isSecretName);
    }
    case "set":
      return args.length === 0;
    case "export":
      return args.every((arg) => /^-p*$/.test(arg));
    case "declare":
    case "typeset": {
      if (args.some((arg) => !/^[-+]/.test(arg))) return false;
      const flags = args.join("");
      return flags === "" || (/[xp]/.test(flags) && !/[fF]/.test(flags));
    }
    case "ps":
      return psShowsEnv(args);
    default:
      return false;
  }
}

function isInfoFlag(arg: string): boolean {
  return arg === "--help" || arg === "--version";
}

/** `env` prints the environment unless it is given a command to run. */
function envDumps(args: string[], depth: number): boolean {
  let cleared = false;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i];
    if (isInfoFlag(arg)) return false;
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "-" || arg === "--ignore-environment") {
      cleared = true;
    } else if (/^--(unset|chdir)$/.test(arg)) {
      i++;
    } else if (arg.startsWith("--split-string=")) {
      return dumps(["env", arg.slice(15), ...args.slice(i + 1)].join(" "), depth + 1);
    } else if (arg.startsWith("--")) {
      continue;
    } else if (arg.startsWith("-")) {
      for (let j = 1; j < arg.length; j++) {
        if (arg[j] === "i") cleared = true;
        if (arg[j] === "S") {
          const attached = arg.slice(j + 1);
          return dumps(["env", attached, ...args.slice(i + 1)].join(" "), depth + 1);
        }
        if ("uCP".includes(arg[j])) {
          if (j === arg.length - 1) i++;
          break;
        }
      }
    } else {
      break;
    }
  }
  while (i < args.length && ASSIGNMENT.test(args[i])) i++;
  const rest = args.slice(i);
  return rest.length ? dumpsEnv(rest, depth) : !cleared;
}

/**
 * `-E` (BSD) and an undashed `e` (`ps eww`) print each process environment.
 * A dashed `-e` only selects every process.
 */
function psShowsEnv(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) continue;
    const dashed = arg.startsWith("-");
    const flags = dashed ? arg.slice(1) : arg;
    // PIDs, expansions and other operands are not option groups.
    if (!dashed && !/^[A-Za-z]/.test(flags)) continue;
    const takesValue = dashed ? "oOpgGtUsq" : "oOptU";
    for (let j = 0; j < flags.length; j++) {
      const flag = flags[j];
      if (flag === "E" || (!dashed && flag === "e")) return true;
      const last = j === flags.length - 1;
      if (takesValue.includes(flag)) {
        if (last) i++;
        break;
      }
      // `-u name` and Linux `-C name` take a value, but `-auxE` is still a flag group.
      if (dashed && last && ((flag === "u" && flags.length === 1) || flag === "C")) {
        if (/^[^-]/.test(args[i + 1] ?? "")) i++;
      }
    }
  }
  return false;
}

/**
 * Split a script into simple commands, each a list of unquoted words.
 * Substitutions and subshells contribute their own commands. Redirections,
 * comments, `case` patterns and heredoc bodies are dropped, except for a
 * heredoc fed to a shell.
 */
function splitCommands(script: string): string[][] {
  const commands: string[][] = [];
  const heredocs: { delimiter: string; stripTabs: boolean; words: string[] }[] = [];
  let i = 0;

  function parse(close: string | undefined, sink: string[][]): void {
    let words: string[] = [];
    let word: string | undefined;
    let redirect: "target" | "heredoc" | undefined;
    let stripTabs = false;

    const endWord = () => {
      if (word === undefined) return;
      if (redirect === "heredoc") heredocs.push({ delimiter: word, stripTabs, words });
      if (!redirect) words.push(word);
      redirect = undefined;
      word = undefined;
    };
    const endCommand = () => {
      endWord();
      redirect = undefined;
      if (words.length) sink.push(words);
      words = [];
    };

    while (i < script.length) {
      const char = script[i];
      const next = script[i + 1];
      if (char === close) {
        i++;
        endCommand();
        return;
      }
      if (char === "\\") {
        if (next !== "\n") word = (word ?? "") + (next ?? "");
        i += 2;
      } else if (char === "'") {
        const end = script.indexOf("'", i + 1);
        const stop = end === -1 ? script.length : end;
        word = (word ?? "") + script.slice(i + 1, stop);
        i = stop + 1;
      } else if (char === '"') {
        i++;
        word = (word ?? "") + doubleQuoted(sink);
      } else if (char === "`" || (char === "$" && (next === "(" || next === "{"))) {
        word = (word ?? "") + substitution(sink);
      } else if (char === "#" && word === undefined) {
        while (i < script.length && script[i] !== "\n") i++;
      } else if (char === "\n") {
        i++;
        endCommand();
        skipHeredocs(sink);
      } else if (/\s/.test(char)) {
        i++;
        endWord();
      } else if ((char === "<" || char === ">") && next === "(") {
        i += 2;
        parse(")", sink);
        word = (word ?? "") + "<()";
      } else if (char === "<" || char === ">" || (char === "&" && next === ">")) {
        // A bare number before the operator is a file descriptor.
        if (word !== undefined && /^\d+$/.test(word)) word = undefined;
        endWord();
        const operator = /^(?:<<<|<<-?|&>>?|>>|>\||[<>]&|<>|[<>])/.exec(script.slice(i, i + 3))![0];
        i += operator.length;
        stripTabs = operator === "<<-";
        redirect = operator.startsWith("<<") && operator !== "<<<" ? "heredoc" : "target";
      } else if (char === "(") {
        i++;
        // Array elements are data, so their "commands" are thrown away.
        parse(")", word?.endsWith("=") ? [] : sink);
      } else if (char === ")") {
        // Unbalanced: this closes a `case` pattern, not a command.
        i++;
        words = [];
        word = undefined;
      } else if (char === ";" || char === "&" || char === "|") {
        i++;
        endCommand();
      } else {
        word = (word ?? "") + char;
        i++;
      }
    }
    endCommand();
  }

  function doubleQuoted(sink: string[][]): string {
    let text = "";
    while (i < script.length && script[i] !== '"') {
      if (script[i] === "\\") {
        const next = script[i + 1] ?? "";
        text += '$`"\\'.includes(next) ? next : next === "\n" ? "" : `\\${next}`;
        i += 2;
      } else if (script[i] === "`" || (script[i] === "$" && /[({]/.test(script[i + 1] ?? ""))) {
        text += substitution(sink);
      } else {
        text += script[i++];
      }
    }
    i++;
    return text;
  }

  /** Consume `$(...)`, `${...}` or backticks. The text left behind is a placeholder. */
  function substitution(sink: string[][]): string {
    if (script[i] === "`") {
      const start = ++i;
      while (i < script.length && script[i] !== "`") i += script[i] === "\\" ? 2 : 1;
      sink.push(...splitCommands(script.slice(start, i)));
      i++;
    } else if (script[i + 1] === "(") {
      i += 2;
      parse(")", sink);
    } else {
      i += 2;
      while (i < script.length && script[i] !== "}") {
        if (script[i] === "\\") i += 2;
        else if (script[i] === "`" || (script[i] === "$" && /[({]/.test(script[i + 1] ?? ""))) {
          substitution(sink);
        } else i++;
      }
      i++;
    }
    return "$_";
  }

  function skipHeredocs(sink: string[][]): void {
    for (const { delimiter, stripTabs, words } of heredocs.splice(0)) {
      const body: string[] = [];
      while (i < script.length) {
        const eol = script.indexOf("\n", i);
        const stop = eol === -1 ? script.length : eol;
        const line = script.slice(i, stop);
        i = stop + 1;
        if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
        body.push(line);
      }
      const name = words[0]?.slice(words[0].lastIndexOf("/") + 1);
      if (name && SHELLS.has(name)) sink.push(...splitCommands(body.join("\n")));
    }
  }

  parse(undefined, commands);
  return commands;
}
