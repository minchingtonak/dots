// Formatter unit tests — run with: node ~/.pi/agent/extensions/bash-pretty/test-format.mjs (node >= 23.6)
// Not loaded by pi (extension loader only picks up index.ts in this directory).
import { formatPrettyCommand, splitShellCommand } from "./format.ts";

const theme = { fg: (_k, s) => s, bold: (s) => s };

const cases = [
	// 1. simple pipe chain
	"kubectl get pods -A | grep -v Running | wc -l",
	// 2. semicolons
	"cd /tmp; ls -la; echo done",
	// 3. mixed
	"a && b || c; d | e; f",
	// 4. pipes/semicolons inside quotes must not split
	`grep "a|b;c" file | sort`,
	`printf '%s\\n' "a;b" ; echo next`,
	// 5. command substitution with separators inside
	"echo $(ls; pwd) | wc -l",
	// 6. [[ ]] guards ||
	'[[ -z "$x" || "$y" = "z" ]] && echo ok',
	// 7. for/do/done
	"for i in 1 2; do echo $i; done",
	// 8. redirects with & (2>&1) and background &
	"cmd >out 2>&1 & wait",
	// 9. heredoc with ; and | inside body
	"cat <<'EOF' > /tmp/f\na; b | c\nEOF\necho next | tr a-z A-Z",
	// 10. heredoc + pipe on first line
	"cat <<'EOF' | jq .\n{\"a\": 1}\nEOF",
	// 11. case statement with ;;
	"case $1 in a) echo A;; b) echo B;; esac",
	// 12. single statement, no pipes -> fallback single line
	"echo hi",
	// 13. unterminated quote -> fallback
	'echo "unclosed',
	// 14. unbalanced paren -> fallback
	"echo $(pwd",
	// 15. backticks with pipe inside
	"echo `ls | head` ; echo done",
	// 16. line continuation
	"echo one \\\n  two | tr a-z A-Z",
	// 17. brace group
	"{ echo a; echo b; } | wc -l",
	// 18. many statements (cap test)
	Array.from({ length: 25 }, (_, i) => `echo ${i}`).join("; "),
	// 19. env-ish and redirects
	"FOO=bar cmd --flag=x 2>/dev/null | grep -v '^#' && sort -u || true",
	// 20. multiple heredocs on one line
	"cat <<A <<B\nA1\nA\nB1\nB\necho after",
];

let failures = 0;
for (const [idx, cmd] of cases.entries()) {
	const lines = formatPrettyCommand(cmd, theme);
	console.log(`\n=== case ${idx + 1} ===`);
	if (lines === null) {
		console.log("[fallback to single line]");
		const stmts = splitShellCommand(cmd);
		if (stmts === null) console.log("(splitter bailed)");
		else console.log(`(single statement: ${stmts.length === 1 && stmts[0].segments.length === 1})`);
	} else {
		for (const l of lines) console.log(l);
	}
}

// assertions
function expect(cond, msg) {
	if (!cond) {
		failures++;
		console.error(`FAIL: ${msg}`);
	}
}

const r1 = formatPrettyCommand(cases[0], theme);
expect(r1.length === 3 && r1[0].startsWith("$ kubectl") && r1[1].startsWith("  | ") && r1[2].startsWith("  | "), "case 1 pipe split");

const r2 = formatPrettyCommand(cases[1], theme);
expect(r2.length === 3 && r2[0].endsWith(" ;") && r2[1].endsWith(" ;"), "case 2 semicolon lines");

const r4 = formatPrettyCommand(cases[3], theme);
expect(r4.length === 2 && r4[0].includes('"a|b;c"'), "case 4 quoted pipe intact");

const r5 = formatPrettyCommand(cases[4], theme);
expect(r5.length === 2 && r5[0].includes("a;b"), "case 5 quoted semicolon intact");

const r6 = formatPrettyCommand(cases[5], theme);
expect(r6[0].includes("$(ls; pwd)"), "case 6 subst intact");
expect(r6.length === 2 && r6[1].includes("| wc -l"), "case 6 outer pipe split");

const r9 = formatPrettyCommand(cases[9], theme);
expect(r9.some((l) => l.includes("a; b | c")), "case 10 heredoc body verbatim");

const r13 = formatPrettyCommand(cases[12], theme);
expect(r13 === null, "case 13 single stmt fallback");

const r14 = formatPrettyCommand(cases[13], theme);
expect(r14 === null, "case 14 unterminated quote fallback");

const r15 = formatPrettyCommand(cases[14], theme);
expect(r15 === null, "case 15 unbalanced paren fallback");

const r16 = formatPrettyCommand(cases[15], theme);
expect(r16 !== null && r16.length === 2 && r16[0].includes("`ls | head`"), "case 16 backtick pipe intact");

const r18 = formatPrettyCommand(cases[18], theme);
expect(r18.length === 16 + 1 && r18[16].startsWith("… +"), "case 19 line cap");

const r20 = formatPrettyCommand(cases[20], theme);
expect(r20.some((l) => l.includes("A1")) && r20.some((l) => l.trim() === "B") && r20.some((l) => l.includes("echo after")), "case 21 multiple heredocs");

console.log(failures === 0 ? "\nALL ASSERTIONS PASSED" : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
