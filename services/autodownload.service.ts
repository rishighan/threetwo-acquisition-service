import type { Producer } from "kafkajs";
import { Kafka } from "kafkajs";
import type { Context, ServiceBroker } from "moleculer";
import { Errors, Service } from "moleculer";
import { nonOverlapping, readIntervalMinutes, SEARCH_INTERVAL_KEY, searchDue } from "../utils/autodownload.utils";
import { fetchVolumeIssues, isSeriesWant } from "../utils/series.expand.utils";
import type { WantRecord } from "../utils/wanted.search.utils";
import { wantKey } from "../utils/wanted.search.utils";

type Comic = WantRecord;

/** How often the scheduled search checks whether it is due. */
const SEARCH_TICK_MS = 60_000;

/** What core's library.expandSeriesWant returns. */
interface Expansion {
	state: string;
	created: number;
	skipped: number;
	owned: number;
	deferred: number;
}

export default class AutoDownloadService extends Service {
	private kafkaProducer!: Producer;

	private readonly BATCH_SIZE = 100;

	private searchClock?: ReturnType<typeof setInterval>;

	// @ts-ignore -- Moleculer requires this constructor signature for service instantiation
	constructor(broker: ServiceBroker) {
		super(broker);
		this.parseServiceSchema({
			name: "autodownload",
			actions: {
				/**
				 * Searches every want (or only the wants in `ids`): series wants expand into issue wants,
				 * issue wants go to the search queue, which stores their candidates. Whether a candidate is
				 * then downloaded on its own is decided after the search (acquisition.autodownload.enabled).
				 */
				searchWantedComics: {
					rest: "POST /searchWantedComics",
					params: { ids: { type: "array", items: "string", optional: true } },
					handler: async (ctx: Context<{ ids?: string[] }>) => {
						try {
							const r = await this.searchWanted(ctx.params.ids);
							return { success: true, message: "Jobs enqueued for background processing.", ...r };
						} catch (error) {
							this.logger.error("Error in searchWantedComics:", error?.message);
							throw new Errors.MoleculerError(
								"Failed to search wanted comics.",
								500,
								"SEARCH_WANTED_COMICS_ERROR",
							);
						}
					},
				},
			},
			methods: {
				/** One pass over the wants (all, or those in `ids`). Returns counts only. */
				searchWanted: async (ids?: string[]) => {
					/* eslint-disable no-await-in-loop */
					let page = 1;
					const limit = this.BATCH_SIZE;
					let comics: Comic[];
					const series: Comic[] = [];
					let queued = 0;
					do {
						comics = await this.broker.call("library.getComicsMarkedAsWanted", { page, limit });
						if (!Array.isArray(comics)) {
							throw new Errors.MoleculerError(
								"Invalid response structure from getComicsMarkedAsWanted",
								500,
								"INVALID_RESPONSE_STRUCTURE",
							);
						}
						// A series is never searched: it expands into issue wants, which the next run searches.
						for (const comic of comics) {
							if (ids && !ids.includes(String(comic._id))) continue;
							if (isSeriesWant(comic)) {
								series.push(comic);
							} else {
								await this.produceJobToKafka(comic);
								queued += 1;
							}
						}
						page += 1;
					} while (comics.length === limit);
					// Expand only after paging: wants created mid-paging would shift the pages still to read.
					for (const comic of series) {
						await this.expandSeries(comic);
					}
					return { queued, expanded: series.length };
				},
				/** List the series' issues from its source and let core add the missing issue wants. Never throws. */
				expandSeries: async (want: Comic) => {
					const { source, volume } = want.wanted;
					try {
						const issues = await fetchVolumeIssues(
							(action, params) => this.broker.call(action, params),
							String(source),
							Number(volume?.id),
						);
						if (!issues) {
							this.logger.warn(`Series ${wantKey(want)}: source ${source} has no issue list, not expanded`);
							return;
						}
						const r: Expansion = await this.broker.call("library.expandSeriesWant", {
							source,
							volume: { id: volume?.id },
							issues,
						});
						this.logger.info(
							`Series ${wantKey(want)}: ${r.state}, ${r.created} created, ${r.skipped} already wanted, ${r.owned} owned, ${r.deferred} deferred`,
						);
					} catch (error) {
						this.logger.error(`Series ${wantKey(want)} not expanded: ${error?.message}`);
					}
				},
				produceJobToKafka: async (comic: Comic) => {
					try {
						await this.kafkaProducer.send({
							topic: "comic-search-jobs",
							messages: [{ value: JSON.stringify({ comic }) }],
						});
						this.logger.info(`Queued ${wantKey(comic)} for search`);
					} catch (error) {
						this.logger.error(`Error queueing ${wantKey(comic)} for search: ${error?.message}`);
					}
				},
			},
			async started() {
				const kafka = new Kafka({
					clientId: "comic-search-service",
					brokers: [process.env.KAFKA_BROKER_URI || "localhost:9092"],
				});
				this.kafkaProducer = kafka.producer();
				await this.kafkaProducer.connect();
				this.logger.info("Kafka producer connected successfully.");
				// Scheduled search: checked every minute (first check ~60s after start), runs when
				// acquisition.search.intervalMinutes has passed since the last run (0 = off). Never overlaps.
				let lastStart: number | undefined;
				const tick = nonOverlapping(async () => {
					try {
						const s: Record<string, unknown> = await this.broker.call("settings.get", { keys: [SEARCH_INTERVAL_KEY] });
						if (!searchDue(readIntervalMinutes(s?.[SEARCH_INTERVAL_KEY]), lastStart, Date.now())) return;
						lastStart = Date.now();
						const r = await this.searchWanted();
						this.logger.info(`Scheduled wanted search: ${r.queued} queued, ${r.expanded} series expanded`);
					} catch (e) {
						this.logger.warn(`Scheduled wanted search failed (${String(e?.code ?? e?.name ?? "error")})`);
					}
				});
				this.searchClock = setInterval(tick, SEARCH_TICK_MS);
			},
			async stopped() {
				clearInterval(this.searchClock);
				await this.kafkaProducer.disconnect();
				this.logger.info("Kafka producer disconnected successfully.");
			},
		});
	}
}
