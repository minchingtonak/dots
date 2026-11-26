/**
 * Status line extension — pi port of ~/.claude/statusline.sh
 *
 * Shows in the footer: model name, a colored context-usage bar, git branch,
 * turn indicator, and provider quota via pluggable QuotaBackend implementations
 * (see QUOTA_BACKENDS): GLM Coding Plan usage for zai, MiMo Token Plan credits
 * for xiaomi*, and OpenRouter session spend plus the key's remaining budget for
 * openrouter. A backend is selected by ctx.model.provider, so switching
 * providers switches the quota source with no code changes. MiMo plan usage
 * sits behind Xiaomi web SSO, so it needs a browser session cookie
 * (api-platform_serviceToken + userId) from https://platform.xiaomimimo.com —
 * the tp-... API key is rejected by that API. Cookie source:
 * $XIAOMI_MIMO_SESSION_COOKIE, else ~/.pi/agent/mimo-cookie.txt (not
 * chezmoi-managed; refresh when it expires). A missing or expired cookie shows
 * a warning-colored ⚡login badge in place of the quota segment.
 * Quota responses are cached for 60s; stale data is served on fetch failure.
 * Also renders a ⬆N badge when extension updates are available (see
 * update-check.mjs; cache in ~/.pi/agent/cache/extension-updates.json).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execSync, spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";

const ZAI_QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
const MIMO_USAGE_URL = "https://platform.xiaomimimo.com/api/v1/tokenPlan/usage";
const MIMO_COOKIE_FILE = `${homedir()}/.pi/agent/mimo-cookie.txt`;
const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";
const QUOTA_TTL_MS = 60_000;
/** Badge a quota backend returns when it needs the user to (re-)supply credentials. */
const QUOTA_LOGIN_BADGE = "⚡login";

const UPDATES_CACHE = `${homedir()}/.pi/agent/cache/extension-updates.json`;
const UPDATES_MANIFEST = `${homedir()}/.pi/agent/npm/package.json`;
const UPDATES_TTL_MS = 3600_000;

/**
 * Quota-backend interface: one implementation per provider family, rendering
 * plan-usage text for the statusline. Selected by ctx.model.provider via
 * `matches()`. `fetchUsage` returns "" when no credential is available and
 * throws on transient failure, which makes cachedQuota() serve the last good
 * text instead of blanking the footer.
 */
interface QuotaBackend {
	id: string;
	matches(provider: string): boolean;
	fetchUsage(ctx: any): Promise<string>;
}

/** 60s TTL cache around a backend's fetchUsage; stale text survives failures. */
function cachedQuota(
	fetchUsage: (ctx: any) => Promise<string>,
): (ctx: any) => Promise<string> {
	let cache: { at: number; text: string } | undefined;
	return async (ctx) => {
		if (cache && Date.now() - cache.at < QUOTA_TTL_MS) return cache.text;
		try {
			const text = await fetchUsage(ctx);
			cache = { at: Date.now(), text };
			return text;
		} catch {
			return cache?.text ?? "";
		}
	};
}

function bar(pct: number): string {
	const filled = Math.round(pct / 10);
	return "█".repeat(filled) + "░".repeat(10 - filled);
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(0)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
	return String(n);
}

/** Compact USD amount; sub-cent precision matters for cheap per-token models. */
function fmtUsd(n: number): string {
	if (!Number.isFinite(n)) return "$?";
	if (n === 0) return "$0";
	const abs = Math.abs(n);
	const digits = abs < 0.01 ? 4 : abs < 1 ? 3 : 2;
	return `$${n.toFixed(digits).replace(/\.?0+$/, "")}`;
}

function gitBranch(): string {
	try {
		return (
			execSync("git branch --show-current", {
				encoding: "utf8",
				timeout: 2000,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim() || "detached"
		);
	} catch {
		return "";
	}
}

/** GLM Coding Plan quota (zai) — dormant while a xiaomi provider is active. */
const zaiQuotaBackend: QuotaBackend = {
	id: "zai",
	matches: (provider) => provider === "zai",
	fetchUsage: cachedQuota(async (ctx) => {
		let token: string | undefined;
		try {
			token = ctx.modelRegistry.getProviderAuth("zai")?.apiKey;
		} catch {
			/* fall through */
		}
		if (!token) {
			try {
				token = JSON.parse(
					readFileSync(`${homedir()}/.pi/agent/auth.json`, "utf8"),
				).zai?.key;
			} catch {
				/* give up quietly */
			}
		}
		token ??= process.env.ZAI_API_KEY ?? process.env.ANTHROPIC_AUTH_TOKEN;
		if (!token) return "";

		const res = await fetch(ZAI_QUOTA_URL, {
			headers: { Authorization: token, "Content-Type": "application/json" },
			signal: AbortSignal.timeout(4000),
		});
		if (!res.ok) throw new Error(`zai quota HTTP ${res.status}`);
		const json: any = await res.json();
		const text = (json?.data?.limits ?? [])
			.slice()
			.sort((a: any, b: any) => a.usage - b.usage)
			.map((l: any) => `${l.currentValue}/${l.usage}`)
			.join("·");
		return text ? `⚡${text}` : "";
	}),
};

function mimoCookie(): string {
	const fromEnv = process.env.XIAOMI_MIMO_SESSION_COOKIE?.trim();
	if (fromEnv) return fromEnv;
	try {
		return readFileSync(MIMO_COOKIE_FILE, "utf8").trim();
	} catch {
		return "";
	}
}

/**
 * Sum this session's OpenRouter-billed spend from pi session entries.
 * OpenRouter responses include provider-reported billed cost, which pi stores as
 * `usage.cost.total` with `totalFromProvider: true`, so this is actual USD
 * rather than a catalog estimate. Entries from other providers are ignored,
 * keeping the number correct when switching providers mid-session.
 */
function openRouterSessionCost(ctx: any): number {
	let total = 0;
	for (const entry of ctx.sessionManager?.getEntries?.() ?? []) {
		let provider: string | undefined;
		let usage: any;
		if (entry?.type === "message" && entry.message?.role === "assistant") {
			provider = entry.message.provider;
			usage = entry.message.usage;
		} else if (entry?.type === "usage") {
			provider = entry.provider;
			usage = entry.usage;
		}
		if (provider !== "openrouter") continue;
		const cost = usage?.cost?.total;
		if (typeof cost === "number" && Number.isFinite(cost)) total += cost;
	}
	return total;
}

/**
 * OpenRouter key budget (monthly `limit`/`limit_remaining`, or all-time
 * `usage` when the key has no limit). Cached separately from session cost so
 * the locally-computed session segment refreshes every turn.
 */
const openRouterKeyStatus = cachedQuota(async (ctx) => {
	let token: string | undefined;
	try {
		token = await ctx.modelRegistry.getApiKeyForProvider("openrouter");
	} catch {
		/* fall through */
	}
	if (!token) {
		try {
			token = JSON.parse(readFileSync(`${homedir()}/.pi/agent/auth.json`, "utf8")).openrouter
				?.access;
		} catch {
			/* give up quietly */
		}
	}
	if (!token) return QUOTA_LOGIN_BADGE;

	const res = await fetch(OPENROUTER_KEY_URL, {
		headers: { Authorization: `Bearer ${token}` },
		signal: AbortSignal.timeout(4000),
	});
	if (res.status === 401 || res.status === 403) return QUOTA_LOGIN_BADGE;
	if (!res.ok) throw new Error(`openrouter key HTTP ${res.status}`);
	const data: any = (await res.json())?.data ?? {};
	if (typeof data.limit === "number" && data.limit > 0) {
		const remaining =
			typeof data.limit_remaining === "number"
				? data.limit_remaining
				: data.limit - (data.usage ?? 0);
		return `${fmtUsd(remaining)}/${fmtUsd(data.limit)} left`;
	}
	return typeof data.usage === "number" ? `${fmtUsd(data.usage)} used` : "";
});

/** OpenRouter: this session's billed spend plus the key's remaining budget. */
const openrouterQuotaBackend: QuotaBackend = {
	id: "openrouter",
	matches: (provider) => provider === "openrouter",
	fetchUsage: async (ctx) => {
		const session = `${fmtUsd(openRouterSessionCost(ctx))} sess`;
		const key = await openRouterKeyStatus(ctx);
		if (key === QUOTA_LOGIN_BADGE) return `⚡${session} ${key}`;
		return `⚡${[session, key].filter(Boolean).join(" · ")}`;
	},
};

/** MiMo Token Plan credits (xiaomi*) — usage API is cookie-auth'd (Xiaomi SSO). */
const mimoQuotaBackend: QuotaBackend = {
	id: "mimo",
	matches: (provider) => provider.startsWith("xiaomi"),
	fetchUsage: cachedQuota(async () => {
		const cookie = mimoCookie();
		if (!cookie) return QUOTA_LOGIN_BADGE;
		const res = await fetch(MIMO_USAGE_URL, {
			headers: { Cookie: cookie },
			signal: AbortSignal.timeout(4000),
		});
		// SSO session expired (or partial cookie) — needs a fresh browser copy.
		if (res.status === 401 || res.status === 403) return QUOTA_LOGIN_BADGE;
		if (!res.ok) throw new Error(`mimo usage HTTP ${res.status}`);
		const json: any = await res.json();
		if (json?.code !== 0) throw new Error(`mimo usage code=${json?.code}`);
		// data.usage.items: plan_total_token, compensation_total_token, ...
		const text = (json?.data?.usage?.items ?? [])
			.filter((i: any) => (i?.limit ?? 0) > 0)
			.map(
				(i: any) =>
					`${Math.round((i.percent ?? i.used / i.limit) * 100)}% ${fmtTokens(i.used)}/${fmtTokens(i.limit)}`,
			)
			.join("·");
		return text ? `⚡${text}` : "";
	}),
};

/** Registered quota backends, in match order. Add new providers here. */
const QUOTA_BACKENDS: QuotaBackend[] = [zaiQuotaBackend, openrouterQuotaBackend, mimoQuotaBackend];

async function quotaFor(ctx: any, provider: string): Promise<string> {
	const backend = QUOTA_BACKENDS.find((b) => b.matches(provider));
	return backend ? backend.fetchUsage(ctx) : "";
}

function maybeKickUpdateCheck(): void {
	// re-check hourly, or sooner after `pi update` bumps the npm manifest
	let cacheAge = Infinity;
	let manifestAge = Infinity;
	try {
		cacheAge = Date.now() - statSync(UPDATES_CACHE).mtimeMs;
	} catch {
		/* no cache yet */
	}
	try {
		manifestAge = Date.now() - statSync(UPDATES_MANIFEST).mtimeMs;
	} catch {
		/* no packages installed yet */
	}
	if (cacheAge < UPDATES_TTL_MS && cacheAge < manifestAge) return;
	try {
		spawn(process.execPath, [`${homedir()}/.pi/agent/extensions/update-check.mjs`], {
			detached: true,
			stdio: "ignore",
		}).unref();
	} catch {
		/* statusline must never break */
	}
}

function updateBadge(ctx: any): string {
	maybeKickUpdateCheck();
	try {
		const cache = JSON.parse(readFileSync(UPDATES_CACHE, "utf8"));
		const count = cache?.count ?? 0;
		if (count > 0) return ctx.ui.theme.fg("warning", `⬆${count}`);
	} catch {
		/* no cache yet */
	}
	return "";
}

async function refresh(ctx: any, spin: string, extra: string): Promise<void> {
	const theme = ctx.ui.theme;
	const parts: string[] = [];

	const model = ctx.model;
	parts.push(theme.fg("dim", model ? model.id : "no-model"));

	const usage = ctx.getContextUsage?.();
	const window =
		model?.context_window ??
		ctx.modelRegistry?.find?.(model?.provider, model?.id)?.context_window ??
		1_000_000; // MiMo & GLM coding plans are 1M; conservative default otherwise
	if (usage && model) {
		const pct = Math.min(100, Math.round((usage.tokens / window) * 100));
		const color = pct >= 90 ? "error" : pct >= 70 ? "warning" : "success";
		parts.push(theme.fg(color, `${bar(pct)} ${pct}%/${fmtTokens(window)}`));
	}

	const branch = gitBranch();
	if (branch) parts.push(theme.fg("accent", branch));

	const badge = updateBadge(ctx);
	if (badge) parts.push(badge);

	const quota = await quotaFor(ctx, String(model?.provider ?? ""));
	const quotaText =
		quota === QUOTA_LOGIN_BADGE ? ` ${theme.fg("warning", quota)}` : quota ? ` ${quota}` : "";
	parts.push(spin + extra + quotaText);

	ctx.ui.setStatus("statusline", parts.join(theme.fg("dim", " | ")));
}

export default function (pi: ExtensionAPI) {
	void pi;
	let turnCount = 0;

	pi.on("session_start", async (_event, ctx) => refresh(ctx, "", "ready"));
	pi.on("turn_start", async (_event, ctx) => {
		turnCount++;
		await refresh(ctx, "◐ ", `turn ${turnCount}`);
	});
	pi.on("turn_end", async (_event, ctx) => refresh(ctx, "✓ ", `turn ${turnCount}`));
	pi.on("model_select", async (_event, ctx) => refresh(ctx, "", "ready"));
}
