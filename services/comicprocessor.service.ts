import type { Consumer, EachMessagePayload } from "kafkajs";
import { Kafka, logLevel } from "kafkajs";
import type { Context, ServiceBroker, ServiceSchema } from "moleculer";
import { Errors, Service } from "moleculer";
import type { Socket } from "socket.io-client";
import io from "socket.io-client";
import {
	AUTO_KEYS,
	canDownload,
	findFresh,
	pickAutoDownload,
	readAutoSettings,
	toStoredCandidates,
	withProwlarrKey,
} from "../utils/autodownload.utils";
import { createSearchStore, MAX_WAIT_MS, SETTLE_MS } from "../utils/search.context";
import { isSeriesWant } from "../utils/series.expand.utils";
import type { Candidate, Scored, WantRecord } from "../utils/wanted.search.utils";
import {
	buildQuery,
	finaliseSearch,
	fromDcpp,
	fromProwlarr,
	wantIdentity,
	wantKey,
	wantName,
} from "../utils/wanted.search.utils";

/** One job per wanted record (a core comic doc), produced by autodownload.searchWantedComics. */
interface Job {
	comic: WantRecord;
}

interface DirectConnectSettings {
	client: { hubs: { value: string }[] };
}

/** A socket.search event from core: AirDC++ data tagged with the search it belongs to. */
interface SearchEvent {
	searchInstanceId: string | number;
	result?: unknown;
}

/** What core's library.setWantedSearch returns: the download already recorded on the want, if any. */
interface SearchRecord {
	matched: number;
	download: { kind: string; id: string } | null;
}

/** Newznab/Torznab category for comics. */
const COMICS_CATEGORY = 7030;

export default class ComicProcessorService extends Service {
	private kafkaConsumer!: Consumer;

	private socketIOInstance!: Socket;

	/** Set on stop: a search cut short by the stop records nothing and downloads nothing. */
	private stopping = false;

	private searches = createSearchStore(
		Number(process.env.SEARCH_SETTLE_MS) || SETTLE_MS,
		Number(process.env.SEARCH_MAX_WAIT_MS) || MAX_WAIT_MS,
	);

	// @ts-ignore -- Moleculer requires this constructor signature for service instantiation
	constructor(
		broker: ServiceBroker,
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		schema: ServiceSchema<object> = { name: "comicProcessor" },
	) {
		super(broker);
		this.parseServiceSchema({
			name: "comicProcessor",
			actions: {
				/**
				 * Manual pick, called by core library.pickWantedCandidate over the broker (not on this
				 * gateway): start a stored candidate and record the download on the want.
				 */
				downloadCandidate: {
					visibility: "public",
					handler: async (ctx: Context<{ want: WantRecord; candidate: Candidate }>) => {
						const { want, candidate } = ctx.params;
						if (candidate?.source !== "prowlarr" || !want?._id) {
							return this.startDownload(want, candidate);
						}
						// A stored link is stripped (no key, query or trackers): search again and use the
						// fresh link of the same result. The link is never logged or returned.
						const fresh = findFresh(candidate, await this.searchProwlarr(buildQuery(want).prowlarr));
						if (!fresh?.link) {
							throw new Errors.MoleculerClientError("Candidate no longer available", 404, "CANDIDATE_GONE");
						}
						// Put the stored API key on it for the stored host only.
						const keys = ["protocol", "hostname", "port", "apiKey"];
						const s: Record<string, unknown> = await this.broker.call("settings.get", {
							keys: keys.map((k) => `acquisition.prowlarr.${k}`),
						});
						return this.startDownload(want, {
							...candidate,
							link: withProwlarrKey(fresh.link, {
								protocol: s["acquisition.prowlarr.protocol"],
								hostname: s["acquisition.prowlarr.hostname"],
								port: s["acquisition.prowlarr.port"],
								apiKey: s["acquisition.prowlarr.apiKey"],
							}),
						});
					},
				},
			},
			methods: {
				/**
				 * Start one candidate through the existing download actions (DC++: core socket.download;
				 * torrent: qbittorrent.addTorrent), then link it to the want (core library.setWantedDownload)
				 * by the DC++ bundle id or the torrent infoHash.
				 */
				startDownload: async (want: WantRecord, c: Candidate) => {
					const comicObjectId = want?._id == null ? "" : String(want._id);
					const dcpp = c?.source === "dc++";
					if (!comicObjectId || !c || !canDownload(c)) {
						throw new Errors.MoleculerClientError("Candidate cannot be downloaded", 422, "NOT_DOWNLOADABLE");
					}
					const id = dcpp
						? (
								await this.broker.call<{ bundleId: string | number }, object>("socket.download", {
									searchInstanceId: c.searchInstanceId,
									resultId: c.id,
									comicObjectId,
									name: c.title,
									size: c.size,
								})
							).bundleId
						: (
								await this.broker.call<{ infoHash: string }, object>("qbittorrent.addTorrent", {
									torrentToDownload: c.link,
									comicObjectId,
								})
							).infoHash;
					const download = { kind: dcpp ? "dc++" : "torrent", id: String(id) };
					await this.broker.call("library.setWantedDownload", { ...wantIdentity(want), download });
					this.logger.info(`Download started for ${wantKey(want)}: ${download.kind} ${download.id}`);
					return download;
				},
				/** One DC++ search per query string; each resolves when its own context settles. */
				searchDcpp: async (want: WantRecord, patterns: string[]): Promise<Candidate[]> => {
					const settings: DirectConnectSettings = await this.broker.call(
						"settings.getSettings",
						{
							settingsKey: "directConnect",
						},
					);
					const hubs = settings.client.hubs.map((hub) => hub.value);
					const contexts = await Promise.all(
						patterns.map(async (pattern) => {
							// AirDC++ host and credentials are read by socket.search from settings.
							const { searchInstanceId } = await this.broker.call<
								{ searchInstanceId: string | number },
								object
							>("socket.search", {
								query: {
									query: { pattern, extensions: ["cbz", "cbr", "cb7"] },
									hub_urls: hubs,
									priority: 5,
								},
								namespace: "/automated",
							});
							const ctx = await this.searches.open(searchInstanceId, wantKey(want), want);
							// socket.download needs the search a result came from.
							return ctx.results.map((c) => ({ ...c, searchInstanceId: String(searchInstanceId) }));
						}),
					);
					return contexts.flat();
				},
				/** Prowlarr answers synchronously: no context needed. */
				searchProwlarr: async (queries: string[]): Promise<Candidate[]> => {
					const pages = await Promise.all(
						queries.map((query) =>
							this.broker.call<unknown[], object>("prowlarr.search", {
								prowlarrQuery: {
									query,
									type: "search",
									categories: [COMICS_CATEGORY],
									limit: 100,
									offset: 0,
								},
							}),
						),
					);
					return pages
						.flat()
						.map(fromProwlarr)
						.filter((c): c is Candidate => c !== null);
				},
				/**
				 * Search every source for one want, record wanted.lastSearch (with the best 10 for a
				 * manual pick) in core, auto-download at most one candidate, and return the candidates
				 * scored and sorted best first.
				 */
				searchWant: async (want: WantRecord): Promise<Scored[]> => {
					if (!wantName(want)) {
						// Nothing to search by: show it as a failed search instead of failing every run unseen.
						this.logger.warn(`Skipped ${wantKey(want)}: the want has no series name`);
						await this.broker.call("library.setWantedSearch", { ...wantIdentity(want), outcome: "error", candidates: [] });
						return [];
					}
					const query = buildQuery(want);
					const runs = await Promise.allSettled([
						this.searchDcpp(want, query.dcpp),
						this.searchProwlarr(query.prowlarr),
					]);
					runs.forEach(
						(r) =>
							r.status === "rejected" &&
							this.logger.warn(`Search source failed: ${r.reason?.message}`),
					);
					if (this.stopping) {
						return [];
					}
					const candidates = runs.flatMap((r) =>
						r.status === "fulfilled" ? r.value : [],
					);
					const { outcome, ranked } = finaliseSearch(
						want,
						candidates,
						runs.every((r) => r.status === "rejected"),
					);
					const record = await this.broker.call<SearchRecord, object>("library.setWantedSearch", {
						...wantIdentity(want),
						outcome,
						candidates: toStoredCandidates(ranked),
					});
					this.logger.info(
						`Searched ${wantKey(want)}: ${outcome}, ${ranked.length} candidates`,
					);
					// The download state comes from core, not from the job: a replayed job is stale.
					if (record?.matched) {
						const settings = readAutoSettings(await this.broker.call("settings.get", { keys: AUTO_KEYS }));
						const fresh = { ...want, wanted: { ...want.wanted, download: record.download } };
						const pick = pickAutoDownload(fresh, ranked, settings);
						if (pick) {
							await this.startDownload(want, pick);
						}
					}
					return ranked;
				},
				processJob: async (job: Job) => {
					try {
						// A series is never searched: autodownload expands it into issue wants. A replayed
						// (fromBeginning) job for a series is dropped here.
						if (isSeriesWant(job.comic)) {
							this.logger.info(`Skipped ${wantKey(job.comic)}: a series is not searched, its issues are`);
							return [];
						}
						return await this.searchWant(job.comic);
					} catch (error) {
						this.logger.error("Error processing job:", error?.message);
						return [];
					}
				},
			},
			async started() {
				const kafka = new Kafka({
					clientId: "comic-processor-service",
					brokers: [process.env.KAFKA_BROKER_URI || "localhost:9092"],
					logLevel: logLevel.INFO,
				});
				this.kafkaConsumer = kafka.consumer({ groupId: "comic-processor-group" });

				this.kafkaConsumer.on("consumer.crash", (event: { payload: Error }) => {
					this.logger.error("Consumer crash:", event);
				});
				this.kafkaConsumer.on("consumer.connect", () => {
					this.logger.info("Consumer connected");
				});
				this.kafkaConsumer.on("consumer.disconnect", () => {
					this.logger.info("Consumer disconnected");
				});
				this.kafkaConsumer.on("consumer.network.request_timeout", () => {
					this.logger.warn("Consumer network request timeout");
				});

				await this.kafkaConsumer.connect();

				await this.kafkaConsumer.subscribe({
					topic: "comic-search-jobs",
					fromBeginning: true,
				});

				await this.kafkaConsumer.run({
					eachMessage: async ({ message, heartbeat }: EachMessagePayload) => {
						if (!message.value) {
							this.logger.warn("Received message with null value");
							return;
						}
						// A search can stay open up to SEARCH_MAX_WAIT_MS: keep the consumer's session alive meanwhile.
						const beat = setInterval(() => heartbeat().catch(() => undefined), 3000);
						try {
							await this.processJob(JSON.parse(message.value.toString()) as Job);
						} finally {
							clearInterval(beat);
						}
					},
				});

				this.socketIOInstance = io(
					`${process.env.SOCKET_SERVICE_URI || "ws://localhost:3001"}/automated`,
					{
						transports: ["websocket"],
						withCredentials: true,
					},
				);
				this.socketIOInstance.on("connect", () => {
					this.logger.info("Socket.IO connected successfully.");
				});
				// Results reach only the context of the search they belong to.
				this.socketIOInstance.on("searchResultAdded", (e: SearchEvent) =>
					this.searches.add(e?.searchInstanceId, fromDcpp(e?.result)),
				);
				this.socketIOInstance.on("searchResultUpdated", (e: SearchEvent) =>
					this.searches.add(e?.searchInstanceId, fromDcpp(e?.result)),
				);
				this.socketIOInstance.on("searchesSent", (e: SearchEvent) =>
					this.searches.touch(e?.searchInstanceId),
				);
			},
			async stopped() {
				this.stopping = true;
				this.searches.closeAll();
				await this.kafkaConsumer.disconnect();

				if (this.socketIOInstance) {
					this.socketIOInstance.close();
				}
			},
		});
	}
}
