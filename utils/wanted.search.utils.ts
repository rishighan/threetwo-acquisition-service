/**
 * Pure search helpers for a wanted comic: build the search strings, and score a search result 0-100.
 * No I/O. Auto-download takes a candidate only when score >= the user's minimum (default 80).
 */

// Weights. The positive parts add up to 100.
/** Series name equals the wanted name after normalising. Highest: the series is the strongest identity signal. */
export const SERIES_EXACT = 50;
/** Most a partial series name can earn (token overlap). Half of exact, so a partial name never reaches 80. */
export const SERIES_PARTIAL = 25;
/** Issue number equals the wanted one. For issue and trade wants a mismatch is a hard 0, not a low score.
 * An arc has no number to match, so it never earns these points (an arc tops out below 80). */
export const NUMBER_MATCH = 25;
/** A year in the title equals the cover year or the volume start year. 21 so that a title without a year
 * tops out at 79: "Batman 012" with no year could be #12 of any Batman volume. */
export const YEAR_EXACT = 21;
/** A year off by one (cover year vs release year). */
export const YEAR_CLOSE = 10;
/** Format cues, 1 point each: a comic archive extension, "digital", a scan-quality word. */
export const FORMAT_MAX = 3;
/** Tie-breaker: downloadable now (seeders > 0, or a DC++ hit) and not a tiny file. */
export const AVAILABLE = 1;
/** Size below which a file is suspicious (a preview or a fake). */
export const MIN_SIZE = 1024 * 1024;
/** Each penalty: a year more than one off, an annual/special not wanted, a collection for an issue want, a non-English tag. */
export const PENALTY = 30;
/** Default minimum score for auto-download (setting acquisition.autodownload.minScore). */
export const DEFAULT_MIN_SCORE = 80;

/** A search result from either channel. DC++: payload.name/size/id. Prowlarr: title/size/seeders/infoHash or guid. */
export interface Candidate {
	source: "dc++" | "prowlarr";
	title: string;
	size?: number;
	seeders?: number;
	id?: string;
	/** Prowlarr: downloadUrl (may carry the API key: never store or log it as is) or magnetUrl. */
	link?: string;
	/** DC++: the AirDC++ search the result belongs to (socket.download needs it) and the file's TTH. */
	searchInstanceId?: string;
	tth?: string;
}

/** The wanted record from core (comic doc), only the fields used here. */
export interface WantRecord {
	_id?: string;
	wanted: {
		download?: { kind: string; id: string } | null;
		source?: string;
		/** Absent on a LoCG pull-list want: its name is sourcedMetadata.locg.name ("Saga #61"). */
		volume?: { id?: number; name: string; start_year?: number | string };
		issue?: { id?: number; issueNumber?: string; coverDate?: string } | null;
	};
	sourcedMetadata?: { locg?: { id?: string; name?: string } };
	canonicalMetadata?: {
		format?: { value?: string };
		coverDate?: { value?: unknown };
		seriesInfo?: { startYear?: number };
	};
}

export type WantKind = "issue" | "trade" | "series" | "arc";
const KINDS = ["issue", "trade", "series", "arc"];

/** Lowercase words, punctuation to spaces, Unicode letters and digits kept, leading "the" dropped. */
const words = (s: string) =>
	s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/^the /, "");

/** Title text for comparing: also strips Latin accents (Pokémon = Pokemon; other scripts untouched), "&" = "and", and apostrophes (Assassin's = Assassins). */
export const normaliseTitle = (s: string) =>
	words(s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ").replace(/['’]/g, ""));

/** Issue number for comparing: "#012" = "12", "000" = "0", "-01" = "-1", "½" = "1/2". */
export const normaliseNumber = (n: unknown) =>
	String(n ?? "").trim().replace(/^#\s*/, "").replace("½", "1/2").toLowerCase().replace(/^(-?)0+(?=\d)/, "$1");

const yearOf = (v: unknown): number | undefined => {
	const m = /(?:^|\D)((?:19|20)\d\d)(?!\d)/.exec(v instanceof Date ? v.toISOString() : String(v ?? ""));
	return m ? Number(m[1]) : undefined;
};

/** The series name to search for: the volume's, else a LoCG want's own name without its "#61" part. */
export const wantName = (want: WantRecord): string | undefined =>
	want.wanted.volume?.name || want.sourcedMetadata?.locg?.name?.replace(/#.*$/, "").trim() || undefined;

/** The facts a want is searched and scored by. */
export const wantFacts = (want: WantRecord) => {
	const { volume, issue } = want.wanted;
	const name = wantName(want) ?? "";
	const cm = want.canonicalMetadata ?? {};
	const format = cm.format?.value ?? "";
	const kind = (KINDS.indexOf(format) >= 0 ? format : issue ? "issue" : "series") as WantKind;
	return {
		kind,
		name,
		series: normaliseTitle(name),
		number: issue ? normaliseNumber(issue.issueNumber) : undefined,
		year: yearOf(issue?.coverDate ?? cm.coverDate?.value),
		startYear: yearOf(cm.seriesInfo?.startYear ?? volume?.start_year),
	};
};

const IS_YEAR = /^(?:19|20)\d\d$/;

/**
 * Split a file or release title into series text, issue number, volume marker, years and bracket tags.
 * The issue number is the first "#N", else the last bare number that is not year-like:
 * "Spider-Man 2099 001" -> 1, "Batman 012 2012" -> 12, "Batman 2012" -> none.
 * "v2" / "Vol. 2" and "(of 12)" / "of 12" are never the issue number.
 */
export const parseTitle = (title: string) => {
	const stem = title.replace(/\.(cb[zr7t]|pdf|epub|zip|rar)$/i, "");
	const tags = (stem.match(/[([{][^)\]}]*[)\]}]/g) ?? []).map((t) => t.slice(1, -1).trim());
	let bare = stem.replace(/[([{][^)\]}]*[)\]}]/g, " ").replace(/_|\.(?!\d)|(?<!\d)\./g, " ");
	const vol = /\b(?:v|vol|volume)\s*(\d+)\b/i.exec(bare);
	const blank = (m: string) => " ".repeat(m.length); // keeps indexes stable
	bare = bare.replace(/\b(?:v|vol|volume)\s*\d+\b/gi, blank).replace(/\bof\s+\d+\b/gi, blank);
	const token = /(?<=^|\s)(#\s*)?(-?\d+(?:\.\d+)?|½|\d+\/\d+)(?=\s|$)/g;
	const found: RegExpExecArray[] = [];
	for (let m = token.exec(bare); m; m = token.exec(bare)) found.push(m);
	const hit = found.find((m) => m[1]) ?? found.filter((m) => !IS_YEAR.test(m[2])).pop();
	const rest = hit ? bare.slice(hit.index + hit[0].length) : "";
	const years = (`${tags.join(" ")} ${rest}`.match(/\b(?:19|20)\d\d\b/g) ?? []).map(Number);
	return {
		series: normaliseTitle(bare.slice(0, Math.min(hit?.index ?? bare.length, vol?.index ?? bare.length))),
		number: hit ? normaliseNumber(hit[2]) : undefined,
		volume: vol ? normaliseNumber(vol[1]) : undefined,
		years,
		tags,
	};
};

/** Search text: punctuation to spaces, accents kept (DC++ matches substrings), leading "the" dropped to widen. */
const queryText = (s: string) => words(s);
const pad3 = (n: string) => n.replace(/^\d+/, (d) => `00${d}`.slice(-Math.max(3, d.length)));
const join = (...parts: unknown[]) => parts.filter((p) => p !== undefined && p !== "").join(" ");

/**
 * Search strings per channel. An issue want sends the padded and the plain number ("batman 012",
 * "batman 12"): files use either. Prowlarr also gets the year, which narrows broad indexer results
 * (indexers cap results); DC++ does not, because DC++ ANDs every term and many files carry no year.
 * Arc and trade wants get a volume-level query; series wants are never searched (processJob skips
 * them, autodownload expands them into issue wants). Numbers like "-1" or "1/2" are left out of
 * the query (a leading "-" can read as an exclusion, "/" cannot be in a file name); the score checks them.
 */
export const buildQuery = (want: WantRecord) => {
	const w = wantFacts(want);
	const name = queryText(w.name);
	const n = w.kind === "issue" ? w.number ?? "" : "";
	if (!/^\d+(\.\d+)?$/.test(n)) return { dcpp: [name], prowlarr: [join(name, w.startYear ?? w.year)] };
	const numbers = pad3(n) === n ? [n] : [pad3(n), n];
	const year = w.year ?? w.startYear;
	return { dcpp: numbers.map((x) => join(name, x)), prowlarr: numbers.map((x) => join(name, x, year)) };
};

const seriesPoints = (want: string, got: string) => {
	if (!got) return 0;
	if (got.replace(/ /g, "") === want.replace(/ /g, "")) return SERIES_EXACT; // "spiderman" = "spider man"
	const a = new Set(want.split(" "));
	const b = new Set(got.split(" "));
	const shared = Array.from(a).filter((x) => b.has(x)).length;
	return Math.round((SERIES_PARTIAL * 2 * shared) / (a.size + b.size));
};

const OFF_SERIES = /\b(annual|special|one shot|oneshot|preview|sketchbook)\b/;
const COLLECTION = /\b(tpb|omnibus|hardcover)\b/;
/** A collected edition. "vol"/"volume" count, bare "v3" does not (files use it for an issue's series volume). */
const TRADE = /\b(tpb|trade paperback|hc|hardcover|omnibus|collected|graphic novel|vol|volume)\b/;

/** A trade want's number in the title: only a titled collection that does not look like a single issue
 * ("v3 012" is issue 12 of volume 3, "#3" is an issue). Anything else has no trade number. */
const tradeNumber = (c: Candidate, t: ReturnType<typeof parseTitle>) => {
	const single = (t.volume !== undefined && t.number !== undefined) || /#\s*\d/.test(c.title);
	return TRADE.test(normaliseTitle(c.title)) && !single ? t.volume ?? t.number : undefined;
};
const LANGUAGES = new Set(
	"french fr german de deutsch spanish es espanol italian ita it portuguese pt br polish pl dutch nl russian ru japanese jp jpn".split(" "),
);

/** Score components; total is what scoreCandidate returns. `rejected` names a hard rule that forced 0. */
export const explainScore = (want: WantRecord, c: Candidate) => {
	const w = wantFacts(want);
	const t = parseTitle(c.title);
	const text = normaliseTitle(c.title);
	const single = w.kind === "issue" || w.kind === "trade";
	const number = w.kind === "trade" ? tradeNumber(c, t) : t.number;
	const wantYears = [w.year, w.startYear].filter((y): y is number => y !== undefined);
	const gap = Math.min(...t.years.map((y) => Math.min(...wantYears.map((x) => Math.abs(x - y)))));
	const parts = {
		hasYear: t.years.length > 0,
		series: seriesPoints(w.series, t.series),
		number:
			w.kind === "series" || (single && number !== undefined && number === w.number) ? NUMBER_MATCH : 0,
		year: gap === 0 ? YEAR_EXACT : gap === 1 ? YEAR_CLOSE : 0,
		format:
			Number(/\.(cbz|cbr|cb7)$/i.test(c.title)) +
			Number(/\bdigital\b/.test(text)) +
			Number(/\b(c2c|hq|hd)\b/.test(text)),
		available: (c.seeders ?? 1) > 0 && (c.size ?? MIN_SIZE) >= MIN_SIZE ? AVAILABLE : 0,
		penalties: {
			wrongYear: gap > 1 && gap !== Infinity ? PENALTY : 0,
			offSeries: OFF_SERIES.test(text) && !OFF_SERIES.test(w.series) ? PENALTY : 0,
			collection: w.kind === "issue" && COLLECTION.test(text) ? PENALTY : 0,
			language: t.tags.some((tag) => LANGUAGES.has(normaliseTitle(tag))) ? PENALTY : 0,
		},
	};
	const p = parts.penalties;
	const sum = parts.series + parts.number + parts.year + parts.format + parts.available;
	const total = Math.max(0, Math.min(100, sum - p.wrongYear - p.offSeries - p.collection - p.language));
	if (single && parts.number === 0) return { ...parts, total: 0, rejected: "issue number" };
	return { ...parts, total, rejected: undefined as string | undefined };
};

/** Integer 0-100: how sure we are that the candidate is the wanted comic. */
export const scoreCandidate = (want: WantRecord, c: Candidate) => explainScore(want, c).total;

/**
 * Auto-download gate. Hard rules on top of the threshold: only an issue or trade want (an arc or series
 * names no single file: manual pick), the title must carry a year that agrees with the want's (within one;
 * else "Batman 012" could be any volume's #12; owner decision, so a want without a year never qualifies)
 * and the number must match. Otherwise: manual pick.
 */
export const isAutoEligible = (want: WantRecord, c: Candidate, settings: { enabled: boolean; minScore: number }) => {
	const kind = wantFacts(want).kind;
	const e = explainScore(want, c);
	return (
		settings.enabled &&
		(kind === "issue" || kind === "trade") &&
		e.year > 0 &&
		!e.rejected &&
		e.total >= settings.minScore
	);
};

/** The fields core's library.setWantedSearch finds this want by (validated there like markWanted). */
export const wantIdentity = (want: WantRecord) => {
	const { source, volume, issue } = want.wanted;
	return {
		source,
		kind: wantFacts(want).kind,
		volume: volume?.id == null ? undefined : { id: volume.id },
		issue: issue?.id == null ? null : { id: issue.id },
		locgId: want.sourcedMetadata?.locg?.id,
	};
};

/** Same key as core's wantedKey: "source:volumeId:issueId", "locg:<id>", or "" when there is none. */
export const wantKey = (want: WantRecord) => {
	const { source, volume, issue } = want.wanted;
	if (source && volume?.id != null) return `${source}:${volume.id}:${issue?.id ?? ""}`;
	const locg = want.sourcedMetadata?.locg?.id;
	return locg ? `locg:${locg}` : "";
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const idOf = (v: unknown) => (v == null || v === "" ? undefined : String(v));

/** An AirDC++ grouped search result (searchResultAdded/Updated `result`) as a Candidate; null if it has no name. */
export const fromDcpp = (r: any): Candidate | null =>
	typeof r?.name === "string"
		? { source: "dc++", title: r.name, size: num(r.size), id: idOf(r.id), tth: idOf(r.tth) }
		: null;

/** A Prowlarr /api/v1/search item as a Candidate; null if it has no title. */
export const fromProwlarr = (r: any): Candidate | null =>
	typeof r?.title === "string"
		? {
				source: "prowlarr",
				title: r.title,
				size: num(r.size),
				seeders: num(r.seeders),
				id: idOf(r.infoHash ?? r.guid),
				link: idOf(r.downloadUrl ?? r.magnetUrl),
			}
		: null;

export interface Scored extends Candidate {
	score: number;
}
export type SearchOutcome = "found" | "none" | "error";

/**
 * End of a want's search, the same for DC++ and Prowlarr results: drop duplicates (same source and id,
 * or same title when there is no id), score each, sort best first. Outcome: "found" when any candidate
 * scores above 0, "error" when every source failed, else "none".
 */
export const finaliseSearch = (want: WantRecord, candidates: Candidate[], allFailed = false) => {
	const seen = new Set<string>();
	const ranked: Scored[] = candidates
		.filter((c) => {
			const k = `${c.source}:${c.id ?? c.title}`;
			return seen.has(k) ? false : !!seen.add(k);
		})
		.map((c) => ({ ...c, score: scoreCandidate(want, c) }))
		.sort((a, b) => b.score - a.score);
	const outcome: SearchOutcome = ranked.some((c) => c.score > 0) ? "found" : allFailed ? "error" : "none";
	return { outcome, ranked };
};
