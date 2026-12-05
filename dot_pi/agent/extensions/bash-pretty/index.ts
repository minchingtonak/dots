/**
 * bash-pretty — pretty-print bash tool calls in the TUI transcript.
 *
 * Re-registers the built-in `bash` tool with a custom renderCall that
 * splits long commands for readability:
 *
 *   - each top-level statement (`;`, `&&`, `||`, `&`, newline) on its own line
 *   - each pipe segment on its own indented line with a dim `|` prefix
 *   - heredoc bodies kept verbatim, indented
 *   - nothing inside quotes, $( ), backticks, ( ), { }, or [[ ]] is split
 *
 * Execution, result rendering (output preview, elapsed time, truncation
 * warnings) and everything else are delegated unchanged to the built-in
 * tool. On malformed input the display falls back to the stock single
 * line. Set BASH_PRETTY_MAX_LINES to change the display cap (default 16).
 *
 * Layout: ~/.pi/agent/extensions/bash-pretty/{index.ts,format.ts}
 */

import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { formatPrettyCommand, MAX_RENDER_LINES, type ThemeLike } from "./format.ts";

function resolveMaxLines(): number {
	const raw = process.env.BASH_PRETTY_MAX_LINES;
	if (raw === undefined) return MAX_RENDER_LINES;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 3 ? parsed : MAX_RENDER_LINES;
}

function buildCallText(args: { command?: unknown; timeout?: unknown }, theme: ThemeLike): string {
	const command = typeof args?.command === "string" ? args.command : "";
	let out: string;
	if (!command) {
		out = theme.fg("toolTitle", theme.bold("$ ..."));
	} else {
		const lines = formatPrettyCommand(command, theme, resolveMaxLines());
		out = lines ? lines.join("\n") : theme.fg("toolTitle", theme.bold(`$ ${command}`));
	}
	if (typeof args?.timeout === "number") {
		out += theme.fg("muted", ` (timeout ${args.timeout}s)`);
	}
	return out;
}

export default function (pi: ExtensionAPI) {
	const original = createBashToolDefinition(process.cwd());

	pi.registerTool({
		...(original as any),
		name: "bash",
		label: "bash",
		renderCall(args: any, theme: ThemeLike, context: any) {
			// Preserve the stock renderer's elapsed-time bookkeeping
			// (the original renderResult reads state.startedAt/endedAt).
			const state = context.state as { startedAt?: number; endedAt?: number };
			if (context.executionStarted && state.startedAt === undefined) {
				state.startedAt = Date.now();
				state.endedAt = undefined;
			}
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(buildCallText(args, theme));
			return text;
		},
	});
}
