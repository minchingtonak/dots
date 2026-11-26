/**
 * Clock — inject the current date/time into the system prompt every turn.
 *
 * before_agent_start fires after each user prompt, before the agent loop.
 * Writing the `clock` section there makes pi include it from the session's
 * first request and emit a section patch (transcript delta) whenever its
 * content changes, so the model always knows today's date across multi-day
 * sessions without invalidating the cached prompt prefix.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event) => {
		const now = new Date();
		const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
		const local = new Intl.DateTimeFormat("en-US", {
			weekday: "long",
			year: "numeric",
			month: "long",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			timeZoneName: "short",
		}).format(now);
		event.systemPromptOptions.sections.clock =
			`Current local time: ${local} (${now.toISOString()}) in ${tz}. ` +
			"Trust this for date/time reasoning; transcript timestamps may be from earlier days.";
	});
}
