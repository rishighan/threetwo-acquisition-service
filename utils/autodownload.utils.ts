/**
 * Pure helpers for the download decision after a want's search. No I/O.
 * Whether a candidate may auto-download is decided by isAutoEligible only. The wanted search itself
 * always runs; acquisition.autodownload.enabled gates only the automatic pick and download.
 */
import type { Candidate, Scored, WantRecord } from "./wanted.search.utils";
import { DEFAULT_MIN_SCORE, isAutoEligible } from "./wanted.search.utils";

export const AUTO_KEYS = ["acquisition.autodownload.enabled", "acquisition.autodownload.minScore"];

/** The two settings as read by settings.get; a missing or bad value falls back to the default (off, 80). */
export const readAutoSettings = (s: Record<string, unknown> = {}) => {
	const min = s["acquisition.autodownload.minScore"];
	return {
		enabled: s["acquisition.autodownload.enabled"] === true,
		minScore: typeof min === "number" && Number.isFinite(min) ? min : DEFAULT_MIN_SCORE,
	};
};

export const SEARCH_INTERVAL_KEY = "acquisition.search.intervalMinutes";
export const DEFAULT_SEARCH_INTERVAL = 60;

/** Minutes between scheduled wanted searches: a number >= 0 (0 = off); anything else is the default 60. */
export const readIntervalMinutes = (v: unknown) => {
	const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
	return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : DEFAULT_SEARCH_INTERVAL;
};

/** A scheduled search is due when the interval is on and none started in the last `minutes`. */
export const searchDue = (minutes: number, lastStart: number | undefined, now: number) =>
	minutes > 0 && (lastStart === undefined || now - lastStart >= minutes * 60_000);

/** Wraps `run` so that a call while a previous one is still running is skipped (resolves undefined). */
export const nonOverlapping = <T>(run: () => Promise<T>) => {
	let busy = false;
	return async (): Promise<T | undefined> => {
		if (busy) return undefined;
		busy = true;
		try {
			return await run();
		} finally {
			busy = false;
		}
	};
};

/** A candidate the existing download actions can start: DC++ needs its search and result id, a torrent its link. */
export const canDownload = (c: Candidate) =>
	c.source === "dc++" ? !!(c.searchInstanceId && c.id) : !!c.link;

/**
 * The one candidate to auto-download, or null. Never when the want already has a download.
 * Otherwise the highest-scoring candidate that isAutoEligible accepts and that can be downloaded.
 */
export const pickAutoDownload = (
	want: WantRecord,
	ranked: Scored[],
	settings: { enabled: boolean; minScore: number },
): Scored | null => {
	if (want.wanted.download) {
		return null;
	}
	return ranked
		.filter((c) => canDownload(c) && isAutoEligible(want, c, settings))
		.reduce<Scored | null>((best, c) => (best && best.score >= c.score ? best : c), null);
};

/** A path segment that names a key, or is long enough to be one (hex 16+, base64-like 24+). */
const KEY_SEGMENT = /^(api_?key|passkey|authkey|rsskey|torrent_pass|token|key)$|^[0-9a-f]{16,}$|^[\w+=-]{24,}$/i;

/**
 * The part of a link that is safe to store, by the same allowlist as core's safeLink: a magnet
 * keeps only `xt` and `dn` (its `tr=` trackers can embed passkeys); an http(s) link keeps no query
 * and no login, and is dropped when a path segment looks like a key. Anything else: undefined.
 * A manual pick re-resolves a Prowlarr candidate by its id, so nothing here has to stay downloadable.
 */
export const storableLink = (link = "") => {
	if (/^magnet:\?/i.test(link)) {
		const all = new URLSearchParams(link.slice(link.indexOf("?") + 1));
		const kept = new URLSearchParams();
		for (const k of ["xt", "dn"]) {
			const v = all.get(k);
			if (v) kept.set(k, v);
		}
		return kept.has("xt") ? `magnet:?${kept}` : undefined;
	}
	let url: URL;
	let segments: string[];
	try {
		url = new URL(link);
		segments = url.pathname.split("/").map((p) => decodeURIComponent(p).replace(/\.\w{1,8}$/, ""));
	} catch {
		return undefined; // unparseable, or a malformed %-encoding: suspicious, dropped
	}
	if (!["http:", "https:"].includes(url.protocol)) return undefined;
	if (segments.some((p) => KEY_SEGMENT.test(p))) return undefined;
	return `${url.protocol}//${url.host}${url.pathname}`;
};

/** A candidate id safe to store: an id that is a URL (Prowlarr guids often are) goes through storableLink. */
export const storableId = (id?: string) => (id && /^[a-z][\w+.-]*:/i.test(id) ? storableLink(id) : id);

/**
 * At pick time: the fresh Prowlarr result that is the stored candidate, by the same stored id and
 * title (a URL id reduced by storableLink can be shared by several results). A stored candidate
 * without an id matches nothing.
 */
export const findFresh = (stored: Candidate, fresh: Candidate[]) =>
	stored.id ? fresh.find((c) => storableId(c.id) === stored.id && c.title === stored.title) : undefined;

export const MAX_STORED = 10;

/** The manual-pick list stored on the want: the best 10, only the fields needed to show and start them. */
export const toStoredCandidates = (ranked: Scored[]) =>
	ranked.slice(0, MAX_STORED).map((c) => ({
		source: c.source,
		title: c.title,
		size: c.size,
		seeders: c.seeders,
		score: c.score,
		id: storableId(c.id),
		link: storableLink(c.link),
		searchInstanceId: c.searchInstanceId,
		tth: c.tth,
	}));

/**
 * At pick time: put the stored Prowlarr API key back, but only on a link to the stored Prowlarr
 * protocol, host and port (the same rule as prowlarr.service: the key goes nowhere else).
 */
export const withProwlarrKey = (
	link: string,
	prowlarr: { protocol?: unknown; hostname?: unknown; port?: unknown; apiKey?: unknown },
) => {
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		return link;
	}
	const protocol = `${String(prowlarr.protocol || "http").toLowerCase()}:`;
	const host = String(prowlarr.hostname ?? "").trim().toLowerCase();
	const port = url.port || (url.protocol === "https:" ? "443" : "80");
	const ours =
		/^https?:$/.test(url.protocol) &&
		url.protocol === protocol &&
		host !== "" &&
		url.hostname.toLowerCase() === host &&
		port === String(prowlarr.port ?? "").trim();
	if (!ours || !prowlarr.apiKey) {
		return link;
	}
	url.searchParams.set("apikey", String(prowlarr.apiKey));
	return url.toString();
};
