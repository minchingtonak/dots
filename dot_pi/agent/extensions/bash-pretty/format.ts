/**
 * bash-pretty — pretty-print bash tool calls in the TUI transcript.
 *
 * Pure formatter, no pi imports: unit-testable with plain `node`.
 *
 * Rules:
 *  - Each top-level statement (separated by `;`, `&&`, `||`, `&`, or a
 *    newline) starts on its own line. The separator is shown dim at the
 *    end of the previous line.
 *  - Each pipe segment within a statement gets its own indented line,
 *    prefixed with a dim `|` (or `|&`).
 *  - Heredoc bodies are kept verbatim (no splitting inside), indented.
 *  - Nothing inside quotes, $( ), ` `, ( ), { }, or [[ ]] is split.
 *  - On any structural anomaly (unbalanced quotes/brackets, empty
 *    segment mid-statement) the formatter bails and the caller falls
 *    back to the default single-line rendering.
 */

export interface PrettySegment {
	text: string;
	/** Pipe operator that preceded this segment ("|" or "|&"); unused on the first segment. */
	pipeOp: string;
}

export interface PrettyStatement {
	segments: PrettySegment[];
	/** Trailing statement operator (";", "&&", "||", "&", ";;"); null when the statement ended at a newline or EOS. */
	suffix: string | null;
}

/** Max rendered lines before truncating with an ellipsis note. */
export const MAX_RENDER_LINES = 16;

const WORD_BOUNDARY = /[\s;&|<>()`,;]/;

/**
 * Split a shell command into statements and pipe segments, shell-aware.
 * Returns null when the structure looks unbalanced or malformed.
 */
export function splitShellCommand(cmd: string): PrettyStatement[] | null {
	const stmts: PrettyStatement[] = [];
	let cur: PrettyStatement | null = null;
	let seg = "";

	let squote = false;
	let dquote = false;
	let paren = 0;
	let brace = 0;
	let dbracket = 0;
	let backtick = 0;

	const pendingHeredocs: { tag: string; dash: boolean }[] = [];
	let inHeredoc = false;
	let heredocBuf = "";
	let heredocOwner: PrettyStatement | null = null;

	const structural = () => paren > 0 || brace > 0 || dbracket > 0 || backtick > 0;

	const appendHeredocBuf = () => {
		if (heredocBuf.trim() === "") {
			heredocBuf = "";
			return;
		}
		const body = heredocBuf.replace(/\n$/, "");
		heredocBuf = "";
		if (!heredocOwner) return;
		if (heredocOwner === cur && heredocOwner.segments.length === 0) {
			// first-line text still accumulating in seg — body follows it
			seg = seg.trim() === "" ? body : `${seg.replace(/\s+$/, "")}\n${body}`;
		} else {
			const first = heredocOwner.segments[0];
			if (first) first.text = first.text === "" ? body : `${first.text}\n${body}`;
		}
	};

	const pushSegment = (pipeOp = "|") => {
		cur ??= { segments: [], suffix: null };
		cur.segments.push({ text: seg.trim(), pipeOp });
		seg = "";
	};

	const pushStatement = (suffix: string | null) => {
		if (!cur && seg.trim() === "") return; // blank between/around separators — drop silently
		pushSegment();
		cur.suffix = suffix;
		stmts.push(cur);
		cur = null;
	};

	let i = 0;
	const n = cmd.length;
	while (i < n) {
		const c = cmd[i];

		// --- heredoc body: consume whole lines verbatim into a buffer ---
		if (inHeredoc) {
			const nl = cmd.indexOf("\n", i);
			const line = nl === -1 ? cmd.slice(i) : cmd.slice(i, nl);
			const hd = pendingHeredocs[0];
			const candidate = hd && hd.dash ? line.replace(/^\t+/, "") : line;
			heredocBuf += line;
			if (nl !== -1) heredocBuf += "\n";
			if (hd && candidate === hd.tag) {
				pendingHeredocs.shift();
				if (pendingHeredocs.length === 0) {
					inHeredoc = false;
					appendHeredocBuf();
					pushStatement(null); // content after the terminator line starts a new statement
				}
			}
			if (nl === -1) {
				appendHeredocBuf();
				break;
			}
			i = nl + 1;
			continue;
		}

		// --- single quotes: everything is literal ---
		if (squote) {
			if (c === "'") squote = false;
			seg += c;
			i++;
			continue;
		}

		// --- double quotes: backslash escapes ---
		if (dquote) {
			if (c === "\\") {
				seg += c + (cmd[i + 1] ?? "");
				i += 2;
				continue;
			}
			if (c === '"') dquote = false;
			seg += c;
			i++;
			continue;
		}

		// --- structural regions: append without interpreting separators ---
		if (c === "'" && !structural()) {
			squote = true;
			seg += c;
			i++;
			continue;
		}
		if (c === '"' && !structural()) {
			dquote = true;
			seg += c;
			i++;
			continue;
		}
		if (c === "`") {
			backtick = backtick > 0 ? backtick - 1 : backtick + 1; // toggle — nested backticks are rare and escaped in practice
			seg += c;
			i++;
			continue;
		}
		if (c === "(") {
			paren++;
			seg += c;
			i++;
			continue;
		}
		if (c === ")") {
			if (paren > 0) paren--;
			seg += c;
			i++;
			continue;
		}
		if (c === "{") {
			brace++;
			seg += c;
			i++;
			continue;
		}
		if (c === "}") {
			if (brace > 0) brace--;
			seg += c;
			i++;
			continue;
		}
		if (
			c === "[" &&
			cmd[i + 1] === "[" &&
			cmd[i + 2] !== "[" &&
			(i === 0 || WORD_BOUNDARY.test(cmd[i - 1] ?? " "))
		) {
			dbracket++;
			seg += "[[";
			i += 2;
			continue;
		}
		if (c === "]" && cmd[i + 1] === "]" && dbracket > 0) {
			dbracket--;
			seg += "]]";
			i += 2;
			continue;
		}

		// --- backslash escape / line continuation ---
		if (c === "\\") {
			seg += c + (cmd[i + 1] ?? "");
			i += 2;
			continue;
		}

		// --- heredoc redirect detection ---
		// Skip inside ((...)) / $((...)) arithmetic shifts; allow inside $(...).
		if (c === "<" && cmd[i + 1] === "<" && cmd[i + 2] !== "<" && !(paren > 0 && cmd[i - 1] === "(")) {
			let j = i + 2;
			let dash = false;
			if (cmd[j] === "-" || cmd[j] === "~") {
				dash = true;
				j++;
			}
			while (cmd[j] === " " || cmd[j] === "\t") j++;
			let tag = "";
			if (cmd[j] === "'" || cmd[j] === '"') {
				const q = cmd[j];
				j++;
				while (j < n && cmd[j] !== q) tag += cmd[j++];
				j++;
			} else {
				while (j < n && !WORD_BOUNDARY.test(cmd[j]) && cmd[j] !== '"' && cmd[j] !== "'") tag += cmd[j++];
			}
			if (tag !== "") {
				if (pendingHeredocs.length === 0) {
					heredocBuf = "";
					// anchor: the statement this heredoc's body belongs to
					cur ??= { segments: [], suffix: null };
					heredocOwner = cur;
				}
				pendingHeredocs.push({ tag, dash });
			}
			seg += cmd.slice(i, j);
			i = j;
			continue;
		}

		// --- newline ---
		if (c === "\n") {
			if (pendingHeredocs.length > 0) {
				inHeredoc = true;
				i++;
				continue;
			}
			if (structural()) {
				seg += c;
				i++;
				continue;
			}
			pushStatement(null);
			i++;
			continue;
		}

		// --- separators (only at top level) ---
		if (!structural()) {
			if (c === ";") {
				if (cmd[i + 1] === ";") {
					pushStatement(";;");
					i += 2;
				} else {
					pushStatement(";");
					i++;
				}
				continue;
			}
			if (c === "&") {
				const prev = cmd[i - 1];
				if (prev === ">" || prev === "<") {
					// part of a redirect like 2>&1 / <&0 — not a separator
					seg += c;
					i++;
					continue;
				}
				if (cmd[i + 1] === "&") {
					pushStatement("&&");
					i += 2;
				} else {
					pushStatement("&");
					i++;
				}
				continue;
			}
			if (c === "|") {
				if (cmd[i + 1] === "|") {
					pushStatement("||");
					i += 2;
				} else if (cmd[i + 1] === "&") {
					pushSegment("|&");
					i += 2;
				} else {
					pushSegment("|");
					i++;
				}
				continue;
			}
		}

		seg += c;
		i++;
	}

	// unterminated constructs — fall back to single line
	if (squote || dquote || paren !== 0 || brace !== 0 || dbracket !== 0 || backtick !== 0) {
		return null;
	}

	pushStatement(null);

	// any empty segment inside a kept statement means something odd — bail
	for (const st of stmts) {
		if (st.segments.some((s) => s.text === "")) return null;
	}
	return stmts;
}

export interface ThemeLike {
	fg: (color: string, text: string) => string;
	bold: (text: string) => string;
}

/**
 * Render a command as styled transcript lines (first line starts with "$ ").
 * Returns null when pretty-printing does not apply (single statement, no
 * pipes, or malformed input) — caller falls back to the default look.
 */
export function formatPrettyCommand(cmd: string, theme: ThemeLike, maxLines: number = MAX_RENDER_LINES): string[] | null {
	const stmts = splitShellCommand(cmd);
	if (!stmts) return null;
	const hasSplit = stmts.length > 1 || stmts.some((s) => s.segments.length > 1);
	if (!hasSplit) return null;

	const lines: string[] = [];
	let first = true;
	for (const st of stmts) {
		for (let j = 0; j < st.segments.length; j++) {
			const segLines = st.segments[j].text.split("\n");
			for (let k = 0; k < segLines.length; k++) {
				const isContinuation = k > 0; // wrapped heredoc body / line continuation
				const body = isContinuation ? `  ${segLines[k]}` : segLines[k];
				if (first) {
					lines.push(theme.fg("toolTitle", theme.bold(`$ ${body}`)));
					first = false;
				} else if (isContinuation) {
					lines.push(theme.fg("toolOutput", body));
				} else if (j === 0) {
					lines.push(theme.fg("toolTitle", theme.bold(body)));
				} else {
					lines.push(theme.fg("dim", `  ${st.segments[j].pipeOp} `) + theme.fg("toolTitle", theme.bold(body)));
				}
			}
		}
		if (st.suffix && lines.length > 0) {
			lines[lines.length - 1] += theme.fg("dim", ` ${st.suffix}`);
		}
	}

	if (lines.length > maxLines) {
		const extra = lines.length - maxLines;
		lines.length = maxLines;
		lines.push(theme.fg("muted", `… +${extra} lines`));
	}
	return lines;
}
