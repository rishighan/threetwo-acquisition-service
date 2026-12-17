import type { Consumer, EachMessagePayload } from "kafkajs";
import { Kafka, logLevel } from "kafkajs";
import type { ServiceBroker, ServiceSchema } from "moleculer";
import { Service } from "moleculer";
import type { Socket } from "socket.io-client";
import io from "socket.io-client";
import { createSearchStore, MAX_WAIT_MS, SETTLE_MS } from "../utils/search.context";
import type { Candidate, Scored, WantRecord } from "../utils/wanted.search.utils";
import {
	buildQuery,
	finaliseSearch,
	fromDcpp,
	fromProwlarr,
	wantIdentity,
	wantKey,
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

/** Newznab/Torznab category for comics. */
const COMICS_CATEGORY = 7030;

export default class ComicProcessorService extends Service {
	private kafkaConsumer!: Consumer;

	private socketIOInstance!: Socket;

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
			methods: {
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
							return this.searches.open(searchInstanceId, wantKey(want), want);
						}),
					);
					return contexts.flatMap((ctx) => ctx.results);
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
				 * Search every source for one want, record wanted.lastSearch in core, and return the
				 * candidates scored and sorted best first. Downloads nothing.
				 */
				searchWant: async (want: WantRecord): Promise<Scored[]> => {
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
					const candidates = runs.flatMap((r) =>
						r.status === "fulfilled" ? r.value : [],
					);
					const { outcome, ranked } = finaliseSearch(
						want,
						candidates,
						runs.every((r) => r.status === "rejected"),
					);
					await this.broker.call("library.setWantedSearch", {
						...wantIdentity(want),
						outcome,
					});
					this.logger.info(
						`Searched ${wantKey(want)}: ${outcome}, ${ranked.length} candidates`,
					);
					return ranked;
				},
				processJob: async (job: Job) => {
					try {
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
				this.searches.closeAll();
				await this.kafkaConsumer.disconnect();

				if (this.socketIOInstance) {
					this.socketIOInstance.close();
				}
			},
		});
	}
}
