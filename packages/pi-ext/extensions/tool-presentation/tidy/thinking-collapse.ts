/**
 * One `Thinking... ×N` line instead of a stack of `Thinking...` lines, display only.
 *
 * With hidden thinking, Pi stacks placeholders in two ways:
 *
 * 1. Inside one message. AssistantMessageComponent merges adjacent thinking blocks, but a tool call
 *    between them splits the run, although tool calls are drawn elsewhere. We give Pi's own
 *    `updateContent` a display copy with those tool calls moved behind the thinking, so Pi merges
 *    the run and keeps its own click-to-expand.
 * 2. Across messages. Chill folds the tool cards between messages to nothing. After each chat
 *    render we look at what every child drew, find runs of thinking-only messages with nothing
 *    visible between them, and let the first one speak for the run while the others draw nothing.
 *    Because the components themselves draw nothing, Pi's row offsets for clicks stay correct.
 *
 * Messages, session entries and model context are never changed. Any surprise in Pi's internals
 * falls back to Pi's own rendering.
 */

type Lines = readonly string[];
type Block = { type: string; text?: string; thinking?: string };
type Message = { content: Block[] };
type MouseHandler = (event: any) => { handled?: boolean } | undefined;
type Label = { text: string; setText(text: string): void };
type Region = { child: Label; onMouse: MouseHandler };

type AssistantMessage = {
	contentContainer: { children: unknown[] };
	hideThinkingBlock: boolean;
	hiddenThinkingLabel: string;
	thinkingVisibilityOverrides: Map<number, boolean>;
	lastMessage?: Message;
	updateContent(message: Message, isStreaming?: boolean): void;
	[HIDDEN_THINKING]?: HiddenThinking;
};
type Update = (this: AssistantMessage, message: Message, isStreaming?: boolean) => void;
type Render = (this: any, width: number) => Lines;
type AssistantProto = { updateContent: Update; render: Render; [HOOK]?: ProtoHook };

/** Pi 1.11 keeps a nested plain container as its own child lines instead of joined lines. */
type LayoutEntry = { kind: "lines"; lines: Lines } | { kind: "nested"; childLines: { height: number } };
/** Pi's private record of what each child drew: `parts` up to Pi 1.10, `entries` from 1.11. */
type ChildLayout = { children: any[]; parts?: Lines[]; entries?: LayoutEntry[] };

type ChatContainer = {
	children: any[];
	childLines?: ChildLayout;
	render(width: number): Lines;
	[HOOK]?: ChatHook;
};

/** What a component tells the chat pass. Present only while its one visible block is thinking. */
export interface HiddenThinking {
	/** The message currently shows a hidden placeholder and nothing else. */
	pure: boolean;
	/** Non-empty thinking blocks behind the placeholder. */
	count: number;
	/** Count on the placeholder: `count`, or the run total when this message leads a run. */
	shown: number;
	/** An earlier message in the run speaks for this one, so it draws nothing. */
	folded: boolean;
	/** The messages that expand and collapse together. Survives expansion, so one click undoes it. */
	run?: AssistantMessage[];
	show(count: number): void;
	/** Pi's own click handler for this block. */
	toggle: MouseHandler;
}

interface View {
	update(component: AssistantMessage, original: Update, message: Message, isStreaming?: boolean): void;
	/** Regroups the chat after a render. True when something changed and it must render again. */
	regroup(chat: ChatContainer): boolean;
}
type ProtoHook = { view?: View; owner: symbol };
type ChatHook = { view?: View; owner: symbol };

const HOOK = Symbol.for("iurysza.tidy.thinking-collapse");
export const HIDDEN_THINKING = Symbol.for("iurysza.tidy.hidden-thinking");
const NOTHING: Lines = [];

export const countedLabel = (label: string, count: number): string => count > 1 ? `${label} ×${count}` : label;

const isVisibleText = (block: Block) => block.type === "text" && !!block.text?.trim();
const isThinking = (block: Block) => block.type === "thinking" && !!block.thinking?.trim();

/** Splits content at visible text and moves thinking to the front of each part. Pure. */
export function groupThinking(content: readonly Block[]): { content: Block[]; counts: number[] } {
	const grouped: Block[] = [];
	const counts: number[] = [];
	let thinking: Block[] = [];
	let rest: Block[] = [];
	const flush = () => {
		grouped.push(...thinking, ...rest);
		if (thinking.length) counts.push(thinking.length);
		thinking = [];
		rest = [];
	};
	for (const block of content) {
		if (isVisibleText(block)) {
			flush();
			grouped.push(block);
		} else (isThinking(block) ? thinking : rest).push(block);
	}
	flush();
	return { content: grouped, counts };
}

const isRegion = (child: any): child is Region => typeof child?.onMouse === "function" && !!child.child;

/** Adds counters to the placeholders Pi just built and records what the chat pass needs. */
function decorate(component: AssistantMessage, counts: number[], previous: HiddenThinking | undefined): void {
	const label = component.hiddenThinkingLabel;
	if (!label.trim()) return;
	const children = component.contentContainer.children;
	const regions = children.filter(isRegion);
	if (regions.length !== counts.length) return;

	regions.forEach((region, index) => {
		const hidden = component.thinkingVisibilityOverrides.get(index) ?? true;
		const count = counts[index]!;
		const text = region.child;
		// Swap the label inside Pi's styled string, so the theme styling stays Pi's.
		const styled = hidden ? text.text : "";
		if (hidden && !styled.includes(label)) return;
		const show = (total: number) => { if (hidden) text.setText(styled.replace(label, () => countedLabel(label, total))); };
		show(count);

		// Exactly Pi's leading spacer and this block: no text, no error or truncation footer.
		if (children.length !== 2) return;
		const toggle = region.onMouse;
		const state: HiddenThinking = {
			pure: hidden, count, shown: count, folded: hidden && previous?.folded === true, run: previous?.run,
			show(total) { state.shown = total; show(total); },
			toggle,
		};
		// Keep the run total between streaming updates, so an unchanged run needs no second render.
		if (hidden && previous?.pure && previous.shown !== previous.count) state.show(previous.shown);
		component[HIDDEN_THINKING] = state;
		region.onMouse = (event) => {
			const run = state.run;
			const result = toggle(event);
			if (!result?.handled) return result;
			for (const peer of run ?? []) {
				const other = peer === component ? undefined : peer[HIDDEN_THINKING];
				if (other?.pure === hidden) other.toggle(event);
			}
			return result;
		};
	});
}

/** Rows each child drew in the last render, or undefined when Pi's record has an unknown shape. */
function childHeights(layout: ChildLayout | undefined): number[] | undefined {
	const heights = layout?.entries?.map((entry) => entry.kind === "nested" ? entry.childLines.height : entry.lines.length)
		?? layout?.parts?.map((lines) => lines.length);
	return heights && heights.length === layout?.children?.length ? heights : undefined;
}

function setRun(run: AssistantMessage[]): boolean {
	const states = run.map((component) => component[HIDDEN_THINKING]!);
	const total = states.reduce((sum, state) => sum + state.count, 0);
	let changed = false;
	states.forEach((state, index) => {
		const folded = index > 0;
		const shown = folded ? state.count : total;
		if (state.folded !== folded || state.shown !== shown) changed = true;
		state.folded = folded;
		if (state.shown !== shown) state.show(shown);
		state.run = run.length > 1 ? run : undefined;
	});
	return changed;
}

const view: View = {
	update(component, original, message, isStreaming) {
		const previous = component[HIDDEN_THINKING];
		component[HIDDEN_THINKING] = undefined;
		if (component.hideThinkingBlock !== true) return original.call(component, message, isStreaming);
		try {
			const { content, counts } = groupThinking(message.content);
			original.call(component, { ...message, content }, isStreaming);
			component.lastMessage = message;
			decorate(component, counts, previous);
		} catch {
			component[HIDDEN_THINKING] = undefined;
			original.call(component, message, isStreaming);
		}
	},
	regroup(chat) {
		const layout = chat.childLines;
		const heights = childHeights(layout);
		if (!layout || !heights) return false;
		let changed = false;
		let run: AssistantMessage[] = [];
		const flush = () => {
			if (run.length && setRun(run)) changed = true;
			run = [];
		};
		layout.children.forEach((child, index) => {
			if (child[HIDDEN_THINKING]?.pure) run.push(child);
			else if (heights[index]! > 0) flush();
		});
		flush();
		return changed;
	},
};

function unfold(chat: ChatContainer): void {
	// Bring every message back first; restoring the counters may fail.
	for (const child of chat.children) if (child[HIDDEN_THINKING]) child[HIDDEN_THINKING].folded = false;
	for (const child of chat.children) {
		if (child[HIDDEN_THINKING]?.pure) setRun([child]);
	}
}

/** Rebuilds messages that were drawn before the hook changed. */
function redraw(chat: ChatContainer): void {
	for (const child of chat.children) {
		if (child?.thinkingVisibilityOverrides && child.lastMessage) child.updateContent(child.lastMessage);
	}
}

const isContainer = (value: any): value is ChatContainer =>
	Array.isArray(value?.children) && typeof value.render === "function" && typeof value.addChild === "function";

/**
 * Finds Pi's transcript container. Both TUI modes mount the same document container first, and it
 * holds exactly [header, loaded resources, chat]. Any other shape means we leave the chat alone.
 */
export function findChatContainer(tui: any): ChatContainer | undefined {
	const document = tui?.children?.[0];
	if (!isContainer(document) || document.children.length !== 3 || !document.children.every(isContainer)) return undefined;
	return document.children[2];
}

function hookPrototype(proto: AssistantProto, owner: symbol): ProtoHook {
	const existing = proto[HOOK];
	if (existing) return existing;
	const hook: ProtoHook = { owner };
	const { updateContent, render } = proto;
	Object.defineProperty(proto, HOOK, { value: hook, configurable: true });
	proto.updateContent = function collapsedUpdateContent(message, isStreaming) {
		if (hook.view) hook.view.update(this, updateContent, message, isStreaming);
		else {
			this[HIDDEN_THINKING] = undefined;
			updateContent.call(this, message, isStreaming);
		}
	};
	proto.render = function collapsedRender(width) {
		return hook.view && this[HIDDEN_THINKING]?.folded ? NOTHING : render.call(this, width);
	};
	return hook;
}

function hookChat(chat: ChatContainer, owner: symbol): ChatHook {
	const existing = chat[HOOK];
	if (existing) return existing;
	const hook: ChatHook = { owner };
	const render = chat.render;
	Object.defineProperty(chat, HOOK, { value: hook, configurable: true });
	chat.render = function collapsedChatRender(width) {
		const lines = render.call(this, width);
		if (!hook.view) return lines;
		try {
			if (!hook.view.regroup(this)) return lines;
		} catch {
			hook.view = undefined;
			try { unfold(this); } catch { /* Pi's rendering below still works */ }
		}
		return render.call(this, width);
	};
	return hook;
}

/**
 * Collapses hidden thinking while a live TUI is attached. Idempotent and reload-safe: the wrappers
 * are added once and a later attach takes them over. Only the current owner can switch them off.
 * Nothing is claimed before `attach`, so a headless session in this process (a subagent) that
 * loads and shuts down the same extension cannot switch off the visible session's view.
 */
export function createThinkingCollapse(prototype: unknown) {
	const proto = prototype as AssistantProto | undefined;
	const owner = Symbol();
	let chat: ChatContainer | undefined;
	return {
		/** True when messages also collapse across the transcript, not only inside each message. */
		attach(tui: unknown): boolean {
			if (typeof proto?.updateContent !== "function" || typeof proto.render !== "function") return false;
			try {
				const hook = hookPrototype(proto, owner);
				hook.owner = owner;
				hook.view = view;
				chat = findChatContainer(tui);
				if (!chat) return false;
				const chatHook = hookChat(chat, owner);
				chatHook.owner = owner;
				chatHook.view = view;
				redraw(chat);
				return true;
			} catch {
				return false;
			}
		},
		dispose(): void {
			const hook = proto?.[HOOK];
			if (hook?.owner !== owner) return;
			hook.view = undefined;
			const chatHook = chat?.[HOOK];
			if (chat && chatHook?.owner === owner) {
				chatHook.view = undefined;
				try { redraw(chat); } catch { /* the next chat rebuild draws natively */ }
			}
			chat = undefined;
		},
	};
}
