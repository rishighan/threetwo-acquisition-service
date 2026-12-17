/**
 * Pure helpers for the download decision after a want's search. No I/O.
 * Whether a candidate may auto-download is decided by isAutoEligible only.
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

/** Query parameters that carry a credential (Prowlarr's, and direct indexer links'). */
const SECRET = /^(apikey|api_key|passkey|token|authkey|torrent_pass|rsskey|key)$/i;

/**
 * A link safe to store: http(s) without key parameters (Prowlarr re-adds its own key at pick time),
 * a magnet without trackers (a private tracker URL holds a passkey). Anything else: undefined.
 */
export const storableLink = (link?: string) => {
	let url: URL;
	try {
		url = new URL(link ?? "");
	} catch {
		return undefined;
	}
	if (url.protocol === "magnet:") {
		const xt = url.searchParams.getAll("xt").map((v) => `xt=${encodeURI(v).replace(/[&#]/g, "")}`);
		const dn = url.searchParams.get("dn");
		return `magnet:?${[...xt, ...(dn ? [`dn=${encodeURIComponent(dn)}`] : [])].join("&")}`;
	}
	if (!["http:", "https:"].includes(url.protocol)) {
		return undefined;
	}
	[...url.searchParams.keys()].filter((k) => SECRET.test(k)).forEach((k) => url.searchParams.delete(k));
	url.username = "";
	url.password = "";
	return url.toString();
};

export const MAX_STORED = 10;

/** The manual-pick list stored on the want: the best 10, only the fields needed to show and start them. */
export const toStoredCandidates = (ranked: Scored[]) =>
	ranked.slice(0, MAX_STORED).map((c) => ({
		source: c.source,
		title: c.title,
		size: c.size,
		seeders: c.seeders,
		score: c.score,
		id: c.id,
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
