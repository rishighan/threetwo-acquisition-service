/**
 * Series wants: list a volume's issues from its metadata source, so core can expand the series into
 * issue wants (library.expandSeriesWant). Series wants are never searched themselves.
 */
import type { WantRecord } from "./wanted.search.utils";

/** One issue of a volume, the shape core's library.expandSeriesWant takes. */
export interface VolumeIssue {
	id: number;
	issueNumber: string;
	coverDate?: string;
}

/** Most pages of issues fetched for one series per run (each page holds up to 100 issues). */
export const MAX_PAGES = 10;
const PAGE_SIZE = 100;

type Call = (action: string, params: object) => Promise<unknown>;

interface IssueList {
	action: string;
	params: (volumeId: number, page: number) => object;
	/** The issues on this page and whether another page follows. */
	read: (res: any, page: number) => { items: unknown[]; more: boolean };
}

/** Per source, the existing metadata action listing a volume's issues, one page at a time. */
export const ISSUE_LISTS: Record<string, IssueList> = {
	// Pages by offset; with an offset the action returns { issues, total }.
	comicvine: {
		action: "comicvine.getIssuesForVolume",
		params: (volumeId, page) => ({ volumeId, offset: (page - 1) * PAGE_SIZE }),
		read: (res, page) => ({ items: res?.issues ?? [], more: page * PAGE_SIZE < (Number(res?.total) || 0) }),
	},
	metron: {
		action: "v1.metron.searchIssues",
		params: (seriesId, page) => ({ series_id: seriesId, page }),
		read: (res) => ({ items: res?.results ?? [], more: !!res?.next }),
	},
	gcd: {
		action: "v1.gcd.searchIssues",
		params: (seriesId, page) => ({ series_id: seriesId, page, limit: PAGE_SIZE }),
		read: (res, page) => ({ items: res?.results ?? [], more: page * PAGE_SIZE < (Number(res?.count) || 0) }),
	},
};

/**
 * A source's issue record as { id, issueNumber, coverDate }; null without a numeric id, and for a
 * GCD variant (a variant is the same issue). ComicVine: issue_number/cover_date. Metron: number
 * (raw API) or issueNumber, cover_date. GCD: issueNumber, keyDate or publicationDate.
 */
export const toVolumeIssue = (r: any): VolumeIssue | null => {
	const id = Number(r?.id);
	if (r?.id == null || r.id === "" || !Number.isFinite(id) || r.variantOfId != null) {
		return null;
	}
	const date = r.cover_date ?? r.keyDate ?? r.publicationDate;
	return {
		id,
		issueNumber: String(r.issue_number ?? r.number ?? r.issueNumber ?? ""),
		...(date ? { coverDate: String(date) } : {}),
	};
};

/**
 * Every issue of the volume, at most `maxPages` pages; null when the source has no issue list
 * (e.g. locg). A broker error propagates: the caller skips this series for this run.
 */
export const fetchVolumeIssues = async (
	call: Call,
	source: string,
	volumeId: number,
	maxPages = MAX_PAGES,
): Promise<VolumeIssue[] | null> => {
	const list = ISSUE_LISTS[source];
	if (!list) {
		return null;
	}
	const issues: VolumeIssue[] = [];
	for (let page = 1; page <= maxPages; page += 1) {
		// eslint-disable-next-line no-await-in-loop
		const { items, more } = list.read(await call(list.action, list.params(volumeId, page)), page);
		issues.push(...items.map(toVolumeIssue).filter((i): i is VolumeIssue => i !== null));
		if (!more || items.length === 0) {
			break;
		}
	}
	return issues;
};

/**
 * A series want (canonical format "series", the same rule core expands by) becomes issue wants and is
 * never searched itself. A record without a format is not a series here.
 */
export const isSeriesWant = (want: WantRecord): boolean => want?.canonicalMetadata?.format?.value === "series";
