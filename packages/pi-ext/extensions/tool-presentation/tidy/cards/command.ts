import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { CYAN, RESET } from "../render.js";

/** Open quotes and brackets, innermost last, plus heredocs whose body has not ended. Carried across lines. */
interface ShellState { open: string[]; heredocs: { word: string; tabs: boolean }[] }
interface Segment { text: string; /** Follows a pipe, so it continues the previous command. */ piped: boolean }

const HEREDOC = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([^\s'"\\;&|<>()]+))/;

/**
 * Split one line after each top-level `&&`, `||`, `|` and `;`. Operators stay at the end of their
 * segment, where the shell also accepts a newline. Quotes, substitutions, `[[ ]]`, comments and
 * heredoc bodies are never split. This is a display scanner, not a shell parser: a construct it
 * misreads can only move a line break, never drop text.
 */
function splitLine(line: string, state: ShellState): Segment[] {
	const heredoc = state.heredocs[0];
	if (heredoc) {
		if ((heredoc.tabs ? line.replace(/^\t+/, "") : line) === heredoc.word) state.heredocs.shift();
		return [{ text: line, piped: false }];
	}
	const { open } = state;
	const segments: Segment[] = [];
	let start = 0;
	let piped = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		const top = open.at(-1);
		if (top === "'") { if (ch === "'") open.pop(); continue; }
		if (ch === "\\") { i++; continue; }
		if (top === "$'") { if (ch === "'") open.pop(); continue; }
		if (ch === "$" && (line[i + 1] === "(" || line[i + 1] === "{")) { open.push(line[++i] === "(" ? ")" : "}"); continue; }
		if (ch === "`") { if (top === "`") open.pop(); else open.push("`"); continue; }
		if (ch === '"') { if (top === '"') open.pop(); else open.push('"'); continue; }
		if (top === '"') continue;
		if (top === "}") { if (ch === "}") open.pop(); else if (ch === "'") open.push("'"); continue; }
		const wordStart = i === 0 || /[\s;&|(]/.test(line[i - 1]);
		if (ch === "#" && wordStart) break;
		if (ch === "'") { open.push(line[i - 1] === "$" ? "$'" : "'"); continue; }
		if (ch === "(") { open.push(")"); continue; }
		if (ch === ")") { if (top === ")") open.pop(); continue; }
		if (wordStart && /^\[\[\s/.test(line.slice(i, i + 3))) { open.push("]]"); i++; continue; }
		if (top === "]]") { if (line.startsWith("]]", i)) { open.pop(); i++; } continue; }
		if (line.startsWith("<<<", i)) { i += 2; continue; }
		if (line.startsWith("<<", i)) {
			const match = line.slice(i).match(HEREDOC);
			if (match) { state.heredocs.push({ word: match[2] ?? match[3] ?? match[4], tabs: match[1] === "-" }); i += match[0].length - 1; }
			continue;
		}
		if (open.length > 0 || (ch === "|" && line[i - 1] === ">")) continue;
		const operator = line.slice(i).match(/^(?:&&|\|\||\|&|\||;;&|;;|;&|;)/)?.[0];
		if (!operator) continue;
		const end = i + operator.length;
		segments.push({ text: line.slice(start, end), piped });
		piped = operator === "|" || operator === "|&";
		start = end + (line.slice(end).match(/^\s*/)?.[0].length ?? 0);
		i = start - 1;
	}
	if (start < line.length) segments.push({ text: line.slice(start), piped });
	return segments;
}

/** Make tabs and control characters safe to measure and print. */
function printable(text: string): string {
	return text.replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f]/g, (c) => {
		const code = c.charCodeAt(0);
		return code < 0x20 ? String.fromCharCode(0x2400 + code) : code === 0x7f ? "\u2421" : "\ufffd";
	});
}

/**
 * The whole command as colored rows no wider than `width`. The command's own newlines stay. Only a
 * line that does not fit is broken: first after shell operators, then by wrapping with a hanging indent.
 */
export function layoutCommand(command: string, width = Number.POSITIVE_INFINITY): string[] {
	const max = Math.max(1, width);
	const roomy = max >= 16;
	const inner = roomy ? max - 4 : max;
	const state: ShellState = { open: [], heredocs: [] };
	const rows: string[] = [];
	const push = (text: string, indent: number) => {
		const pad = " ".repeat(indent);
		if (indent + visibleWidth(text) <= inner) { rows.push(pad + text); return; }
		const hang = roomy ? 2 : 0;
		wrapTextWithAnsi(text, Math.max(1, inner - indent - hang)).forEach((row, i) => rows.push(pad + (i > 0 ? " ".repeat(hang) : "") + row));
	};
	for (const line of command.trimEnd().split(/\r?\n/)) {
		// Always scan, so quotes and heredocs opened on a short line still count on the next.
		const segments = splitLine(line, state);
		const text = printable(line);
		if (visibleWidth(text) <= inner) { rows.push(text); continue; }
		const lead = roomy ? Math.min(text.length - text.trimStart().length, Math.floor(inner / 3)) : 0;
		segments.forEach((segment, i) => push(printable(i === 0 ? segment.text.trimStart() : segment.text), lead + (segment.piped && roomy ? 2 : 0)));
	}
	return rows.map((row, i) => {
		const gutter = !roomy ? "" : i === 0 ? `  ${CYAN}$ ${RESET}` : "    ";
		const text = `${gutter}${CYAN}${row}${RESET}`;
		return visibleWidth(text) <= max ? text : truncateToWidth(text, max, "");
	});
}
