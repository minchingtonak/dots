/**
 * Prompt Suggest — Claude Code-style next-prompt ghost suggestions.
 *
 * After each agent run settles, ask a fast model what the user would most
 * likely type next and show it as faint ghost text in the empty editor.
 *
 * - Tab accepts the suggestion.
 * - Typing anything else (or any other key) dismisses it.
 *
 * Commands:
 *   /prompt-suggest          toggle
 *   /prompt-suggest on|off   set explicitly
 *
 * Environment:
 *   PI_PROMPT_SUGGEST_MODEL  "provider/model" or bare model id (default: active model)
 *   PI_PROMPT_SUGGEST=0      disable at startup
 */

import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { styleText, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { appendFileSync } from "node:fs";

const DEBUG = process.env.PI_PROMPT_SUGGEST_DEBUG === "1";
const DEBUG_LOG = "/tmp/prompt-suggest-debug.log";

function debug(...parts: unknown[]): void {
	if (!DEBUG) return;
	try {
		appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${parts.join(" ")}\n`);
	} catch {
		// best-effort
	}
}

const MAX_TRANSCRIPT_CHARS = 12_000;
const MAX_SUGGESTION_CHARS = 120;
const GENERATE_TIMEOUT_MS = 20_000;

let enabled = process.env.PI_PROMPT_SUGGEST !== "0";
let activeEditor: SuggestionEditor | undefined;
let generation = 0;
let generationAbort: AbortController | undefined;

function cancelPendingGeneration(): void {
	generation++;
	generationAbort?.abort();
	generationAbort = undefined;
}

/* ------------------------------------------------------------------ */
/* Editor                                                              */
/* ------------------------------------------------------------------ */

export class SuggestionEditor extends CustomEditor {
	private suggestion: string | null = null;
	private readonly kb: KeybindingsManager;
	private readonly onUserInput: () => void;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		onUserInput: () => void,
	) {
		super(tui, theme, keybindings);
		this.kb = keybindings;
		this.onUserInput = onUserInput;
	}

	setSuggestion(text: string | null): void {
		if (this.suggestion === text) return;
		debug("editor.suggestion", text === null ? "<null>" : `${text.length}c`);
		this.suggestion = text;
		this.invalidate();
		this.tui.requestRender();
	}

	setText(text: string): void {
		super.setText(text);
		// Programmatic text (fork restore, paste-to-editor, etc.) invalidates a ghost.
		if (text.length > 0 && this.suggestion !== null) {
			this.suggestion = null;
			this.invalidate();
			this.tui.requestRender();
		}
	}

	handleInput(data: string): void {
		// Any keypress means the user has taken over; stop a pending prediction.
		this.onUserInput();

		if (this.suggestion !== null) {
			if (this.kb.matches(data, "tui.input.tab")) {
				debug("editor.tab-accept", JSON.stringify(this.suggestion));
				const suggestion = this.suggestion;
				this.suggestion = null;
				this.setText(suggestion);
				this.invalidate();
				this.tui.requestRender();
				return;
			}

			// Any other key rejects the suggestion and proceeds normally.
			debug("editor.dismiss", JSON.stringify(data));
			this.suggestion = null;
			this.invalidate();
			this.tui.requestRender();
		}
		super.handleInput(data);
	}

	render(width: number): string[] {
		const lines = super.render(width);
		if (this.suggestion === null || this.getText().length > 0 || lines.length < 3) {
			return lines;
		}

		const paddingX = Math.min(this.getPaddingX(), Math.max(0, Math.floor((width - 1) / 2)));
		const line = (lines[1] ?? "").trimEnd();
		const used = visibleWidth(line);
		// One separating space, then as much of the suggestion as fits.
		const available = width - used - paddingX - 1;
		if (available <= 0) return lines;

		const ghostText = truncateToWidth(this.suggestion, available, "…");
		if (!ghostText) return lines;

		const ghost = styleText(` ${ghostText}`, { dim: true }, "truecolor");
		const pad = " ".repeat(Math.max(0, width - used - visibleWidth(ghost)));
		lines[1] = line + ghost + pad;
		return lines;
	}
}

/* ------------------------------------------------------------------ */
/* Transcript excerpt                                                  */
/* ------------------------------------------------------------------ */

type ContentBlock = {
	type?: string;
	text?: string;
	name?: string;
	arguments?: unknown;
};

type SessionEntryLike = {
	type: string;
	message?: {
		role?: string;
		content?: unknown;
		toolName?: string;
		isError?: boolean;
	};
};

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const block = part as ContentBlock;
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function brief(value: string, max: number): string {
	const oneLine = value.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function buildTranscript(entries: readonly SessionEntryLike[], cwd: string): string {
	const parts: string[] = [];

	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message?.role) continue;
		const message = entry.message;
		const text = contentText(message.content);

		if (message.role === "user") {
			if (text.trim()) parts.push(`User: ${brief(text, 1_500)}`);
		} else if (message.role === "assistant") {
			const toolCalls: string[] = [];
			if (Array.isArray(message.content)) {
				for (const part of message.content) {
					const block = part as ContentBlock;
					if (block?.type === "toolCall" && typeof block.name === "string") {
						toolCalls.push(block.name);
					}
				}
			}
			const lines = [text.trim(), ...toolCalls.map((name) => `[called ${name}]`)].filter(Boolean);
			if (lines.length > 0) parts.push(`Assistant: ${brief(lines.join(" "), 1_500)}`);
		} else if (message.role === "toolResult" && message.toolName) {
			const status = message.isError ? " (error)" : "";
			parts.push(`Tool ${message.toolName}${status}: ${brief(text, 400)}`);
		}
	}

	// Keep the most recent content only.
	let transcript = "";
	for (let i = parts.length - 1; i >= 0; i--) {
		const part = parts[i]!;
		if (transcript.length + part.length + 2 > MAX_TRANSCRIPT_CHARS) break;
		transcript = transcript ? `${part}\n\n${transcript}` : part;
	}

	return `Working directory: ${cwd}\n\n${transcript}`;
}

/* ------------------------------------------------------------------ */
/* Generation                                                          */
/* ------------------------------------------------------------------ */

const SYSTEM_PROMPT = `You predict the next message a developer will type to a coding agent in an ongoing session.

The final assistant message matters most: respond to its open question or its stated next step.

Rules:
- Write it as the developer speaking: "run the tests", "use JSON storage", "yes, do that".
- One short sentence, at most ${MAX_SUGGESTION_CHARS} characters.
- If the last assistant message asks the developer a question, answer that question directly.
- If the task just finished, suggest the natural next step (test it, commit it, review it, clean up).
- Do not start with filler words like "Great", "Okay", or "Sure".
- No quotes, markdown, or prefixes like "Suggestion:".
- If there is no sensible next prompt, reply with exactly: NONE`;

function cleanSuggestion(raw: string): string | null {
	let text = raw.trim().split("\n").find((line) => line.trim()) ?? "";
	text = text.trim();
	text = text.replace(/^(?:suggestion|next prompt|user):\s*/i, "");
	text = text.replace(/^```[a-z]*\s*|```$/gi, "");
	text = text.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "");
	text = text.trim().replace(/\s+/g, " ");
	if (!text || /^(?:none|n\/a|no suggestion\.?)$/i.test(text)) return null;
	if (text.length > MAX_SUGGESTION_CHARS) {
		text = text.slice(0, MAX_SUGGESTION_CHARS - 1).trimEnd() + "…";
	}
	return text;
}

function resolveModel(ctx: ExtensionContext) {
	const wanted = process.env.PI_PROMPT_SUGGEST_MODEL?.trim();
	if (wanted) {
		const slash = wanted.indexOf("/");
		if (slash > 0) {
			const found = ctx.modelRegistry.find(wanted.slice(0, slash), wanted.slice(slash + 1));
			if (found) return found;
		}
		const byId = ctx.modelRegistry.getAvailable().find((model) => model.id === wanted);
		if (byId) return byId;
	}
	return ctx.model;
}

async function generateSuggestion(ctx: ExtensionContext, signal: AbortSignal): Promise<string | null> {
	const model = resolveModel(ctx);
	if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) {
		debug("model.unavailable", model ? `${model.provider}/${model.id}` : "<none>");
		return null;
	}
	debug("model", `${model.provider}/${model.id}`);

	const transcript = buildTranscript(
		ctx.sessionManager.getBranch() as unknown as SessionEntryLike[],
		ctx.cwd,
	);
	if (!transcript.trim()) return null;

	const response = await ctx.modelRegistry
		.streamSimple(
			model,
			{
				systemPrompt: SYSTEM_PROMPT,
				messages: [
					{
						role: "user",
						content: `Here is the recent conversation:\n\n<conversation>\n${transcript}\n</conversation>`,
						timestamp: Date.now(),
					},
				],
			},
			{
				maxTokens: 80,
				temperature: 0.7,
				signal,
				cacheRetention: "none",
			},
		)
		.result();

	const text = response.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");

	debug("raw", JSON.stringify(text.slice(0, 300)));
	return cleanSuggestion(text);
}

/* ------------------------------------------------------------------ */
/* Extension                                                           */
/* ------------------------------------------------------------------ */

export default function (pi: ExtensionAPI) {
	pi.registerCommand("prompt-suggest", {
		description: "Toggle Claude Code-style next-prompt suggestions",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			enabled = arg === "on" ? true : arg === "off" ? false : !enabled;
			if (!enabled) {
				cancelPendingGeneration();
				activeEditor?.setSuggestion(null);
			}
			ctx.ui.notify(`Prompt suggestions ${enabled ? "on" : "off"}`, "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		debug("session_start install editor");
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = new SuggestionEditor(tui, theme, keybindings, () => {
				cancelPendingGeneration();
			});
			activeEditor = editor;
			return editor;
		});
	});

	pi.on("session_shutdown", () => {
		cancelPendingGeneration();
		activeEditor = undefined;
	});

	pi.on("agent_start", () => {
		cancelPendingGeneration();
		activeEditor?.setSuggestion(null);
	});

	pi.on("input", () => {
		cancelPendingGeneration();
		activeEditor?.setSuggestion(null);
	});

	pi.on("agent_settled", (event, ctx) => {
		debug(
			"agent_settled",
			`enabled=${enabled}`,
			`mode=${ctx.mode}`,
			`aborted=${event.aborted}`,
			`editor=${Boolean(activeEditor)}`,
			`draft=${activeEditor?.getText().length ?? -1}`,
		);
		if (!enabled || ctx.mode !== "tui" || event.aborted) {
			cancelPendingGeneration();
			return;
		}

		const editor = activeEditor;
		if (!editor || editor.getText().length > 0 || !ctx.isIdle()) return;

		cancelPendingGeneration();
		const current = generation;
		const abort = new AbortController();
		generationAbort = abort;
		const timeout = setTimeout(() => abort.abort(), GENERATE_TIMEOUT_MS);

		void (async () => {
			try {
				const suggestion = await generateSuggestion(ctx, abort.signal);
				debug("generated", suggestion === null ? "<null>" : JSON.stringify(suggestion));
				if (current !== generation) return;
				if (!suggestion) return;
				if (!activeEditor || activeEditor.getText().length > 0) return;
				if (!ctx.isIdle()) return;
				activeEditor.setSuggestion(suggestion);
			} catch (error) {
				debug("generate.error", error instanceof Error ? error.message : String(error));
				// Silent: suggestions are best-effort.
			} finally {
				clearTimeout(timeout);
				if (current === generation) generationAbort = undefined;
			}
		})();
	});
}
