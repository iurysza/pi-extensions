/**
 * Session-related leader-key actions: session tree, session picker, and the
 * Compaction submenu, which holds every way to shrink a session and its settings.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { TreeSelectorComponent, SessionSelectorComponent, SessionManager } from "@earendil-works/pi-coding-agent";
import type { TopLevelEntry } from "./types.js";
import { tryNavigateTree, trySwitchSession } from "./context-helpers.js";
import { withHerdrNavigationPassthrough } from "./herdr-navigation.js";
import { loadHandoffConfig } from "../handoff/config.js";
import type { SettingsTab } from "../shared/minification-settings.js";

async function openSessionTree(pi: ExtensionAPI, ctx: ExtensionContext) {
	const tree = ctx.sessionManager.getTree();
	const currentLeafId = ctx.sessionManager.getLeafId();

	const selectedId = await withHerdrNavigationPassthrough(() => ctx.ui.custom<string | null>(
		(tui, _theme, _kb, done) => {
			const termRows = tui.terminal?.rows ?? 40;
			const selector = new TreeSelectorComponent(
				tree,
				currentLeafId,
				termRows,
				(entryId) => done(entryId),
				() => done(null),
				(entryId, label) => pi.setLabel(entryId, label),
			);
			return {
				render: (w: number) => selector.render(w),
				invalidate: () => selector.invalidate(),
				handleInput: (data: string) => {
					selector.handleInput(data);
					tui.requestRender();
				},
			};
		},
		{
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "90%",
				minWidth: 60,
				maxHeight: "85%",
			},
		},
	));

	if (selectedId && selectedId !== currentLeafId) {
		await tryNavigateTree(ctx, selectedId);
	}
}

async function openSessionPicker(pi: ExtensionAPI, ctx: ExtensionContext) {
	const currentCwd = ctx.cwd;
	const currentSessionFilePath = ctx.sessionManager.getSessionFile();

	const currentSessionsLoader = async (onProgress?: (loaded: number, total: number) => void) => {
		return SessionManager.list(currentCwd, undefined, onProgress);
	};
	const allSessionsLoader = async (onProgress?: (loaded: number, total: number) => void) => {
		return SessionManager.listAll(onProgress);
	};

	const selectedPath = await withHerdrNavigationPassthrough(() => ctx.ui.custom<string | null>(
		(tui, _theme, _kb, done) => {
			const selector = new SessionSelectorComponent(
				currentSessionsLoader,
				allSessionsLoader,
				(sessionPath) => done(sessionPath),
				() => done(null),
				() => done(null),
				() => tui.requestRender(),
				{
					renameSession: async (sessionPath, currentName) => {
						const name = (currentName ?? "").trim();
						const mgr = SessionManager.open(sessionPath);
						mgr.appendSessionInfo(name);
					},
					showRenameHint: true,
				},
				currentSessionFilePath,
			);
			return {
				render: (w: number) => selector.render(w),
				invalidate: () => selector.invalidate(),
				handleInput: (data: string) => {
					selector.handleInput(data);
					tui.requestRender();
				},
			};
		},
		{
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "90%",
				minWidth: 60,
				maxHeight: "85%",
			},
		},
	));

	if (selectedPath) {
		await trySwitchSession(ctx, selectedPath);
	}
}

/** Put a command in the editor and press Enter, for built-ins that only the editor runs. */
function submit(ctx: ExtensionContext, command: string): void {
	ctx.ui.setEditorText(command);
	setTimeout(() => process.stdin.emit("data", "\r"), 0);
}

function hasCommand(pi: ExtensionAPI, name: string): boolean {
	return pi.getCommands().some((command) => command.name === name);
}

/** Run an extension command without touching the draft in the editor. */
function dispatch(pi: ExtensionAPI, ctx: ExtensionContext, name: string, args = ""): void {
	if (!hasCommand(pi, name)) {
		ctx.ui.notify(`Leader Key: /${name} is not available`, "warning");
		return;
	}
	pi.sendUserMessage(`/${name}${args && ` ${args}`}`, { expandPromptTemplates: true });
}

async function openSettings(pi: ExtensionAPI, ctx: ExtensionContext, name: string, tab: SettingsTab): Promise<void> {
	if (hasCommand(pi, name)) return dispatch(pi, ctx, name, "settings");
	const { openMinificationSettings } = await import("../shared/minification-settings.js");
	await openMinificationSettings(pi, ctx, tab);
}

function buildCompactionEntries(pi: ExtensionAPI): TopLevelEntry {
	const placement = loadHandoffConfig().defaultPlacement;
	const other = placement === "split" ? "tab" : "split";
	return {
		type: "group",
		group: {
			key: "c",
			label: "Compaction",
			items: [
				{
					key: "c",
					label: "Compact now",
					description: "LLM summary; ⇧ with focus",
					action: (ctx) => submit(ctx, "/compact"),
					shiftAction: (ctx) => ctx.ui.setEditorText("/compact "),
				},
				{
					key: "h",
					label: "Handoff",
					description: `${placement}; ⇧ ${other}`,
					action: (ctx) => ctx.ui.setEditorText("/handoff "),
					shiftAction: (ctx) => ctx.ui.setEditorText(`/handoff --${other} `),
				},
				...(hasCommand(pi, "pi-vcc") ? [{
					key: "v",
					label: "Compact with VCC",
					description: "algorithmic summary",
					action: (ctx: ExtensionContext) => submit(ctx, "/pi-vcc"),
				}] : []),
				{
					key: "p",
					label: "Prepare summary",
					description: "warm background summary now",
					action: (ctx) => dispatch(pi, ctx, "compact-model", "prepare"),
				},
				{
					key: "s",
					label: "Status",
					description: "models, thresholds & background state",
					action: (ctx) => dispatch(pi, ctx, "compact-model"),
				},
				{
					key: "o",
					label: "Compaction settings",
					description: "model, thresholds, exit & prompt",
					action: (ctx) => openSettings(pi, ctx, "compact-model", "compaction"),
				},
				{
					key: "d",
					label: "Handoff settings",
					description: "placement, model & context",
					action: (ctx) => openSettings(pi, ctx, "handoff", "handoff"),
				},
			],
		},
	};
}

export function buildSessionEntries(pi: ExtensionAPI): TopLevelEntry {
	return {
		type: "group",
		group: {
			key: "s",
			label: "Session",
			items: [
				{
					key: "n",
					label: "New session",
					description: "start fresh",
					action: (ctx) => {
						ctx.ui.setEditorText("/new");
						setTimeout(() => process.stdin.emit("data", "\r"), 0);
					},
				},
				{
					key: "s",
					label: "Resume session",
					description: "pick & switch",
					action: (ctx) => openSessionPicker(pi, ctx),
				},
				{
					key: "t",
					label: "Session tree",
					description: "navigate branches",
					action: (ctx) => openSessionTree(pi, ctx),
				},
				{
					key: "f",
					label: "Fork session",
					description: "split; ⇧ tab",
					action: (ctx) => {
						ctx.ui.setEditorText("/split-fork");
						setTimeout(() => process.stdin.emit("data", "\r"), 0);
					},
					shiftAction: (ctx) => {
						ctx.ui.setEditorText("/split-fork --tab");
						setTimeout(() => process.stdin.emit("data", "\r"), 0);
					},
				},
				buildCompactionEntries(pi),
			],
		},
	};
}
