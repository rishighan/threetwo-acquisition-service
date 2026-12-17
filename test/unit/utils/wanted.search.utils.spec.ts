import {
	buildQuery,
	Candidate,
	explainScore,
	finaliseSearch,
	fromDcpp,
	fromProwlarr,
	wantIdentity,
	wantKey,
	wantName,
	isAutoEligible,
	normaliseNumber,
	normaliseTitle,
	parseTitle,
	scoreCandidate,
	WantRecord,
} from "../../../utils/wanted.search.utils";

const want = (name: string, issueNumber: string | null, coverDate?: string, startYear?: number, format?: string): WantRecord => ({
	wanted: { volume: { name }, issue: issueNumber === null ? null : { issueNumber, coverDate } },
	canonicalMetadata: { format: format ? { value: format } : undefined, seriesInfo: { startYear } },
});

const batman12 = want("Batman", "12", "2012-10-01", 2011, "issue");
const batman0 = want("Batman", "0", "2012-11-01", 2011, "issue");
const sm2099 = want("Spider-Man 2099", "1", "2014-09-01", 2014, "issue");
const flashMinus1 = want("The Flash", "-1", "1997-09-01", 1987, "issue");
const avengersHalf = want("Avengers", "1/2", "1999-12-01", 1998, "issue");
const pokemon = want("Pokémon Adventures", "12", "2014-05-01", 2009, "issue");
const batmanRobin = want("Batman & Robin", "1", "2009-08-01", 2009, "issue");
const sagaTrade = want("Saga", "1", "2012-10-01", 2012, "trade");
const sagaSeries = want("Saga", null, undefined, 2012, "series");
const batmanTrade3 = want("Batman", "3", "2016-01-01", 2016, "trade");

const dc = (title: string): Candidate => ({ source: "dc++", title, size: 40e6 });
const pl = (title: string, seeders = 10): Candidate => ({ source: "prowlarr", title, size: 40e6, seeders });

type Band = "accept" | "reject" | "zero";
const band = (score: number): Band => (score >= 80 ? "accept" : score > 0 ? "reject" : "zero");

const table: [WantRecord, Candidate, Band][] = [
	[batman12, dc("Batman 012 (2012) (Digital) (Zone-Empire).cbz"), "accept"],
	[batman12, dc("Batman v2 012 (2012).cbz"), "accept"],
	[batman12, pl("Batman #12 (of 12) (2012)"), "accept"],
	[batman12, dc("Batman 12 (2012).cbr"), "accept"],
	[batman12, dc("Batman 012 (2011) (digital).cbz"), "accept"], // volume start year
	[batman12, dc("Batman 012 (2013).cbz"), "accept"], // off by one
	[batman12, dc("Batman 012 2012.cbz"), "accept"], // bare year after the number
	[batman12, pl("Batman Vol. 2 #12 (2012)"), "accept"],
	[batman12, dc("Batman_012_(2012)_(Digital).cbz"), "accept"],
	[batman12, dc("Batman 012 (2012) (c2c) (HQ).cbz"), "accept"],
	[batman12, dc("Batman 012.cbz"), "reject"], // no year: could be any Batman volume
	[batman12, dc("Batman 012 (2016).cbz"), "reject"], // wrong volume year
	[batman12, dc("Batman Annual 012 (2012).cbz"), "reject"],
	[batman12, dc("The Batman Strikes 012 (2012).cbz"), "reject"],
	[batman12, dc("Batman Beyond 012 (2012).cbz"), "reject"],
	[batman12, dc("Batman 012 (2012) (French).cbz"), "reject"],
	[batman12, pl("Batman 012 (2012) TPB"), "reject"],
	[batman12, pl("Batman 012 (2012) (Digital)", 0), "accept"], // dead torrent only loses the tie-break point
	[batman12, dc("Batman 013 (2012).cbz"), "zero"],
	[batman12, dc("Batman 112 (2012).cbz"), "zero"],
	[batman12, dc("Batman 001 (2012).cbz"), "zero"],
	[batman12, dc("Batman Annual 001 (2012).cbz"), "zero"],
	[batman12, dc("Batman 2012.cbz"), "zero"], // a year is not an issue number
	[batman12, pl("Batman (2011) Complete"), "zero"],
	[batman0, dc("Batman 000 (2012) (Digital).cbz"), "accept"],
	[batman0, pl("Batman 0 (2012)"), "accept"],
	[batman0, dc("Batman 010 (2012).cbz"), "zero"],
	[sm2099, dc("Spider-Man 2099 001 (2014) (Digital).cbz"), "accept"],
	[sm2099, pl("Spider-Man 2099 #1 (2014)"), "accept"],
	[sm2099, dc("Spiderman 2099 001 (2014).cbz"), "accept"],
	[sm2099, dc("Spider-Man 2099 (2014).cbz"), "zero"], // 2099 is part of the name
	[sm2099, dc("Spider-Man 2099 002 (2014).cbz"), "zero"],
	[flashMinus1, dc("The Flash -1 (1997).cbz"), "accept"],
	[flashMinus1, dc("Flash #-1 (1997) (Digital).cbz"), "accept"],
	[flashMinus1, dc("Flash 001 (1997).cbz"), "zero"],
	[avengersHalf, dc("Avengers ½ (1999).cbz"), "accept"],
	[avengersHalf, pl("Avengers #1/2 (1999)"), "accept"],
	[avengersHalf, dc("Avengers 001 (1999).cbz"), "zero"],
	[pokemon, dc("Pokemon Adventures 012 (2014) (Digital).cbz"), "accept"],
	[pokemon, dc("Pokémon Adventures 012 (2014).cbz"), "accept"],
	[pokemon, dc("ポケットモンスター 012 (2014).cbz"), "reject"],
	[batmanRobin, dc("Batman and Robin 001 (2009) (Digital).cbz"), "accept"],
	[batmanRobin, dc("Batman & Robin 001 (2009).cbz"), "accept"],
	[batmanRobin, dc("Batman 001 (2009).cbz"), "reject"],
	[sagaTrade, dc("Saga Vol. 1 (2012) (Digital).cbz"), "accept"],
	[sagaTrade, pl("Saga v1 TPB (2012)"), "accept"],
	[sagaTrade, dc("Saga Vol. 2 (2013).cbz"), "zero"],
	[batmanTrade3, dc("Batman v3 012 (2016).cbz"), "zero"], // issue 12 of volume 3, not a trade
	[batmanTrade3, pl("Batman TPB #3 (2016)"), "zero"], // "#3" is an issue
	[batmanTrade3, dc("Batman v3 (2016).cbz"), "zero"], // no trade marker
	[batmanTrade3, pl("Batman Vol. 3 (2016) (Digital)"), "accept"],
	[batmanTrade3, pl("Batman v3 TPB (2016)"), "accept"],
	[sagaSeries, pl("Saga (2012-2018) (Complete) (Digital)"), "accept"],
	[sagaSeries, dc("Saga 054 (2018).cbz"), "reject"],
];

describe("scoreCandidate: realistic titles", () => {
	test.each(table.map(([w, c, b]) => [c.title, b, w, c] as const))("%s -> %s", (_t, expected, w, c) => {
		expect(band(scoreCandidate(w, c))).toBe(expected);
	});

	test("the best match scores 99 or 100 and explains itself", () => {
		const e = explainScore(batman12, dc("Batman 012 (2012) (Digital) (HD).cbz"));
		expect(e).toEqual({
			hasYear: true, series: 50, number: 25, year: 21, format: 3, available: 1,
			penalties: { wrongYear: 0, offSeries: 0, collection: 0, language: 0 },
			total: 100, rejected: undefined,
		});
	});

	test("a wrong number names the hard rule", () => {
		expect(explainScore(batman12, dc("Batman 013 (2012).cbz"))).toMatchObject({ total: 0, rejected: "issue number" });
	});

	test("a tiny file loses the tie-break point", () => {
		const big = scoreCandidate(batman12, dc("Batman 012 (2012).cbz"));
		const tiny = scoreCandidate(batman12, { source: "dc++", title: "Batman 012 (2012).cbz", size: 1000 });
		expect(big - tiny).toBe(1);
	});

	test("a want without any year never auto-accepts", () => {
		const noYear = want("Batman", "12");
		expect(scoreCandidate(noYear, pl("Batman 012 (2012) (Digital) (HQ).cbz"))).toBeLessThan(80);
	});
});

describe("isAutoEligible", () => {
	const on = { enabled: true, minScore: 80 };
	const low = { enabled: true, minScore: 50 };
	test("enabled, above the threshold, with a year and the right number", () => {
		expect(isAutoEligible(batman12, dc("Batman 012 (2012) (Digital).cbz"), on)).toBe(true);
	});
	test("no year in the title: never eligible, even with a low threshold", () => {
		expect(scoreCandidate(batman12, dc("Batman 012.cbz"))).toBeGreaterThanOrEqual(50);
		expect(explainScore(batman12, dc("Batman 012.cbz")).hasYear).toBe(false);
		expect(isAutoEligible(batman12, dc("Batman 012.cbz"), low)).toBe(false);
	});
	test("the year must agree with the want's, not only be present, even with a low threshold", () => {
		expect(isAutoEligible(batman12, dc("Batman 012 (1940).cbz"), low)).toBe(false);
		expect(isAutoEligible(want("Batman", "12"), dc("Batman 012 (2016) (Digital).cbz"), { enabled: true, minScore: 0 })).toBe(false);
		expect(isAutoEligible(batman12, dc("Batman 012 (2013).cbz"), on)).toBe(true); // off by one still agrees
	});
	test("disabled", () => {
		expect(isAutoEligible(batman12, dc("Batman 012 (2012).cbz"), { enabled: false, minScore: 80 })).toBe(false);
	});
	test("below the threshold", () => {
		expect(isAutoEligible(batman12, dc("Batman Beyond 012 (2012).cbz"), on)).toBe(false);
	});
	test("wrong number, even with threshold 0", () => {
		expect(isAutoEligible(batman12, dc("Batman 013 (2012).cbz"), { enabled: true, minScore: 0 })).toBe(false);
	});
	test("a single issue never matches a trade want (review repro)", () => {
		expect(isAutoEligible(batmanTrade3, dc("Batman v3 012 (2016).cbz"), { enabled: true, minScore: 0 })).toBe(false);
		expect(explainScore(batmanTrade3, dc("Batman v3 012 (2016).cbz")).rejected).toBe("issue number");
	});
	test("trade wants follow the same year rule", () => {
		expect(isAutoEligible(sagaTrade, dc("Saga Vol. 1 (2012).cbz"), low)).toBe(true);
		expect(isAutoEligible(sagaTrade, dc("Saga Vol. 1 (Digital).cbz"), low)).toBe(false);
	});
	test("an arc or series want is never eligible: it names no single file (manual pick)", () => {
		const arc = want("Batman", null, undefined, 2016, "arc");
		const batman012 = dc("Batman 012 (2016).cbz");
		expect(isAutoEligible(arc, batman012, { enabled: true, minScore: 0 })).toBe(false);
		expect(isAutoEligible(sagaSeries, pl("Saga (2012) (Complete)"), low)).toBe(false);
		expect(isAutoEligible(want("Saga", null, undefined, 2012), pl("Saga (2012) (Complete)"), low)).toBe(false); // no format: derived series
	});
	test("an arc earns no issue-number points, so it is listed below the threshold, not as matched", () => {
		const e = explainScore(want("Batman", null, undefined, 2016, "arc"), dc("Batman 012 (2016).cbz"));
		expect(e).toMatchObject({ number: 0, rejected: undefined });
		expect(e.total).toBeGreaterThan(0);
		expect(e.total).toBeLessThan(80);
	});
});

describe("properties", () => {
	// Deterministic pseudo-random titles from realistic fragments.
	let seed = 42;
	const rand = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed % n;
	};
	const pick = <T>(xs: T[]) => xs[rand(xs.length)];
	const series = ["Batman", "The Batman", "Batman Annual", "Batman Beyond", "Spider-Man 2099", "Saga", "Pokémon Adventures", "X-Men", ""];
	const numbers = ["", "001", "012", "12", "#12", "#1", "0", "-1", "½", "1.5", "2012", "100", "v2 012", "Vol. 1", "12 (of 12)"];
	const tails = ["", "(2012)", "(2011)", "(2016)", "(1999)", "(Digital)", "(French)", "TPB", "(c2c)", "[Zone-Empire]"];
	const exts = ["", ".cbz", ".cbr", ".pdf"];
	const titles = Array.from({ length: 2000 }, () =>
		[pick(series), pick(numbers), pick(tails), pick(tails)].join(" ").trim() + pick(exts),
	);
	const wants = [batman12, batman0, sm2099, flashMinus1, avengersHalf, pokemon, batmanRobin, sagaTrade, sagaSeries];

	test("every score is an integer in 0..100", () => {
		for (const t of titles) for (const w of wants) {
			const s = scoreCandidate(w, pl(t, rand(3)));
			expect(Number.isInteger(s) && s >= 0 && s <= 100).toBe(true);
		}
	});

	test("an issue want scores 0 whenever the parsed number differs", () => {
		for (const t of titles) for (const w of [batman12, batman0, sm2099, flashMinus1, avengersHalf, pokemon]) {
			const n = parseTitle(t).number;
			if (n !== w.wanted.issue?.issueNumber && n !== normaliseNumber(w.wanted.issue?.issueNumber)) {
				expect(scoreCandidate(w, dc(t))).toBe(0);
			}
		}
	});

	test("total equals the clamped sum of the explained parts", () => {
		for (const t of titles) {
			const e = explainScore(batman12, dc(t));
			const p = e.penalties;
			const sum = e.series + e.number + e.year + e.format + e.available - p.wrongYear - p.offSeries - p.collection - p.language;
			expect(e.total).toBe(e.rejected ? 0 : Math.max(0, Math.min(100, sum)));
		}
	});
});

describe("parseTitle", () => {
	test.each([
		["Batman 012 (2012) (Digital) (Zone-Empire).cbz", "batman", "12", [2012]],
		["Batman v2 012", "batman", "12", []],
		["Batman #12 (of 12)", "batman", "12", []],
		["Batman 12 of 12 (2012)", "batman", "12", [2012]],
		["Spider-Man 2099 001 (2014)", "spider man 2099", "1", [2014]],
		["Batman 012 2012", "batman", "12", [2012]],
		["Batman 2012", "batman 2012", undefined, []],
		["The Flash -1 (1997)", "flash", "-1", [1997]],
		["Avengers ½", "avengers", "1/2", []],
		["Avengers #1/2 (1999)", "avengers", "1/2", [1999]],
		["Batman 000", "batman", "0", []],
		["Batman 001.5 (2012).cbz", "batman", "1.5", [2012]],
		["100 Bullets 012", "100 bullets", "12", []],
		["Batman 012 (1920px)", "batman", "12", []],
	])("%s", (title, series, number, years) => {
		expect(parseTitle(title)).toMatchObject({ series, number, years });
	});

	test("volume markers are kept apart from the number", () => {
		expect(parseTitle("Saga Vol. 1 (2012)")).toMatchObject({ series: "saga", number: undefined, volume: "1" });
	});
});

describe("normalisers", () => {
	test.each([
		["The Amazing Spider-Man", "amazing spider man"],
		["Batman & Robin", "batman and robin"],
		["Pokémon", "pokemon"],
		["Assassin's Creed", "assassins creed"],
		["Batman: The Dark Knight", "batman the dark knight"],
		["ポケットモンスター", "ポケットモンスター"],
		["  X-Men!!  ", "x men"],
	])("normaliseTitle(%s)", (input, out) => expect(normaliseTitle(input)).toBe(out));

	test.each([
		["#012", "12"], ["000", "0"], ["-01", "-1"], ["½", "1/2"], ["012.5", "12.5"], ["0.5", "0.5"], [12, "12"], [undefined, ""],
	])("normaliseNumber(%s)", (input, out) => expect(normaliseNumber(input)).toBe(out));
});

describe("buildQuery", () => {
	test("issue want: padded and plain number; Prowlarr adds the cover year", () => {
		expect(buildQuery(batman12)).toEqual({
			dcpp: ["batman 012", "batman 12"],
			prowlarr: ["batman 012 2012", "batman 12 2012"],
		});
	});

	test("three-digit and zero numbers are sent once", () => {
		expect(buildQuery(want("Batman", "100", "1956-06-01")).dcpp).toEqual(["batman 100"]);
		expect(buildQuery(batman0).dcpp).toEqual(["batman 000", "batman 0"]);
	});

	test("no year known: Prowlarr gets no year", () => {
		expect(buildQuery(want("Batman", "12")).prowlarr).toEqual(["batman 012", "batman 12"]);
	});

	test("punctuation, accents and a leading 'The'", () => {
		expect(buildQuery(want("The Amazing Spider-Man", "1")).dcpp).toEqual(["amazing spider man 001", "amazing spider man 1"]);
		expect(buildQuery(pokemon).dcpp).toEqual(["pokémon adventures 012", "pokémon adventures 12"]);
		expect(buildQuery(batmanRobin).dcpp).toEqual(["batman robin 001", "batman robin 1"]);
	});

	test("-1 and 1/2 fall back to the volume-level query", () => {
		expect(buildQuery(flashMinus1)).toEqual({ dcpp: ["flash"], prowlarr: ["flash 1987"] });
		expect(buildQuery(avengersHalf)).toEqual({ dcpp: ["avengers"], prowlarr: ["avengers 1998"] });
	});

	test("series and trade wants are volume-level", () => {
		expect(buildQuery(sagaSeries)).toEqual({ dcpp: ["saga"], prowlarr: ["saga 2012"] });
		expect(buildQuery(sagaTrade)).toEqual({ dcpp: ["saga"], prowlarr: ["saga 2012"] });
	});

	test("kind falls back to issue/series when the format is not set", () => {
		const doc: WantRecord = { wanted: { volume: { name: "Saga", start_year: "2012" }, issue: null } };
		expect(buildQuery(doc)).toEqual({ dcpp: ["saga"], prowlarr: ["saga 2012"] });
		const issue: WantRecord = { wanted: { volume: { name: "Saga" }, issue: { issueNumber: "3", coverDate: "2012-12-01" } } };
		expect(buildQuery(issue).dcpp).toEqual(["saga 003", "saga 3"]);
	});
});

describe("wantIdentity and wantKey", () => {
	const doc = (o: Partial<WantRecord["wanted"]>, locg?: string): WantRecord => ({
		wanted: { source: "comicvine", volume: { id: 796, name: "Batman" }, issue: { id: 1201, issueNumber: "12" }, ...o },
		sourcedMetadata: locg ? { locg: { id: locg } } : undefined,
	});

	it("an issue want: the markWanted identity fields and core's key", () => {
		expect(wantIdentity(doc({}))).toEqual({
			source: "comicvine",
			kind: "issue",
			volume: { id: 796 },
			issue: { id: 1201 },
			locgId: undefined,
		});
		expect(wantKey(doc({}))).toBe("comicvine:796:1201");
	});

	it("a series want has no issue", () => {
		const s = doc({ issue: null });
		expect(wantIdentity(s)).toMatchObject({ kind: "series", issue: null });
		expect(wantKey(s)).toBe("comicvine:796:");
	});

	it("a pull-list want without a volume id is keyed by its LoCG id", () => {
		const l = doc({ source: "locg", volume: { name: "Batman" } }, "abc");
		expect(wantIdentity(l)).toMatchObject({ source: "locg", volume: undefined, locgId: "abc" });
		expect(wantKey(l)).toBe("locg:abc");
		expect(wantKey(doc({ source: undefined, volume: { name: "x" } }))).toBe("");
	});

	it("a converted pull-list want has no volume at all: its name comes from the LoCG record", () => {
		const l: WantRecord = {
			wanted: { source: "locg", issue: { id: 9912345, issueNumber: "61" } },
			sourcedMetadata: { locg: { id: "9912345", name: "Saga #61" } },
			canonicalMetadata: { format: { value: "issue" } },
		};
		expect(wantKey(l)).toBe("locg:9912345");
		expect(wantIdentity(l)).toMatchObject({ source: "locg", kind: "issue", volume: undefined, locgId: "9912345" });
		expect(wantName(l)).toBe("Saga");
		expect(buildQuery(l).dcpp).toEqual(["saga 061", "saga 61"]);
		expect(wantName({ ...l, sourcedMetadata: { locg: { id: "9912345" } } })).toBeUndefined();
	});
});

describe("fromDcpp and fromProwlarr", () => {
	it("maps an AirDC++ grouped result", () => {
		expect(fromDcpp({ id: "TTH", name: "Batman 012.cbz", size: 4e7, hits: 3 })).toEqual({
			source: "dc++",
			title: "Batman 012.cbz",
			size: 4e7,
			id: "TTH",
		});
	});

	it("maps a Prowlarr item: infoHash first, then guid", () => {
		expect(fromProwlarr({ title: "Batman 012 (2012)", size: 4e7, seeders: 5, infoHash: "abc", guid: "g" })).toEqual({
			source: "prowlarr",
			title: "Batman 012 (2012)",
			size: 4e7,
			seeders: 5,
			id: "abc",
		});
		expect(fromProwlarr({ title: "x", guid: "g" })?.id).toBe("g");
	});

	it.each([undefined, null, {}, { name: 5 }, { title: "only a title" }])("rejects a DC++ result without a name: %p", (r) => {
		expect(fromDcpp(r)).toBeNull();
	});

	it("drops non-numeric size and seeders", () => {
		expect(fromProwlarr({ title: "x", size: "big", seeders: NaN })).toEqual({ source: "prowlarr", title: "x" });
	});
});

describe("finaliseSearch", () => {
	it("scores, removes duplicates and sorts best first; found when any scores above 0", () => {
		const { outcome, ranked } = finaliseSearch(batman12, [
			{ ...dc("Batman 013 (2012).cbz"), id: "c" },
			{ ...dc("Batman 012.cbz"), id: "b" },
			{ ...dc("Batman 012 (2012) (Digital).cbz"), id: "a" },
			{ ...dc("Batman 012 (2012) (Digital).cbz"), id: "a" }, // the same file from the second DC++ query
			pl("Batman 012 (2012) (Digital).cbz"), // another source: kept
		]);
		expect(outcome).toBe("found");
		expect(ranked.map((c) => [c.source, c.id ?? c.title, c.score])).toEqual([
			["dc++", "a", scoreCandidate(batman12, dc("Batman 012 (2012) (Digital).cbz"))],
			["prowlarr", "Batman 012 (2012) (Digital).cbz", scoreCandidate(batman12, pl("Batman 012 (2012) (Digital).cbz"))],
			["dc++", "b", scoreCandidate(batman12, dc("Batman 012.cbz"))],
			["dc++", "c", 0],
		]);
	});

	it("none when nothing scores above 0, error only when every source failed", () => {
		expect(finaliseSearch(batman12, [dc("Batman 013 (2012).cbz")]).outcome).toBe("none");
		expect(finaliseSearch(batman12, []).outcome).toBe("none");
		expect(finaliseSearch(batman12, [], true)).toEqual({ outcome: "error", ranked: [] });
	});
});
