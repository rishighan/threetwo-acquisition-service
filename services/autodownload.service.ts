import type { Producer } from "kafkajs";
import { Kafka } from "kafkajs";
import type { Context, ServiceBroker } from "moleculer";
import { Errors, Service } from "moleculer";
import { AUTO_KEYS, readAutoSettings } from "../utils/autodownload.utils";
import { fetchVolumeIssues, isSeriesWant } from "../utils/series.expand.utils";
import type { WantRecord } from "../utils/wanted.search.utils";
import { wantKey } from "../utils/wanted.search.utils";

type Comic = WantRecord;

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

	// @ts-ignore -- Moleculer requires this constructor signature for service instantiation
	constructor(broker: ServiceBroker) {
		super(broker);
		this.parseServiceSchema({
			name: "autodownload",
			actions: {
				searchWantedComics: {
					rest: "POST /searchWantedComics",
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					handler: async (ctx: Context<Record<string, never>>) => {
						try {
							// Design 4.1: with auto-download off, nothing runs: no series expanded, no want searched.
							const settings = readAutoSettings(await this.broker.call("settings.get", { keys: AUTO_KEYS }));
							if (!settings.enabled) {
								this.logger.info("Auto-download is off: no series expanded, no want searched");
								return { success: true, message: "Auto-download is off: nothing searched." };
							}
							/* eslint-disable no-await-in-loop */
							let page = 1;
							const limit = this.BATCH_SIZE;
							let comics: Comic[];
							const series: Comic[] = [];
							do {
								comics = await this.broker.call(
									"library.getComicsMarkedAsWanted",
									{ page, limit },
								);
								// Log debugging info
								this.logger.info(
									"Received comics from getComicsMarkedAsWanted:",
									JSON.stringify(comics, null, 2),
								);
								if (!Array.isArray(comics)) {
									this.logger.error(
										"Invalid response structure",
										JSON.stringify(comics, null, 2),
									);
									throw new Errors.MoleculerError(
										"Invalid response structure from getComicsMarkedAsWanted",
										500,
										"INVALID_RESPONSE_STRUCTURE",
									);
								}
								this.logger.info(
									`Fetched ${comics.length} comics from page ${page}`,
								);
								// A series is never searched: it expands into issue wants, which the next run searches.
								for (const comic of comics) {
									if (isSeriesWant(comic)) {
										series.push(comic);
									} else {
										await this.produceJobToKafka(comic);
									}
								}
								page += 1;
							} while (comics.length === limit);
							// Expand only after paging: wants created mid-paging would shift the pages still to read.
							for (const comic of series) {
								await this.expandSeries(comic);
							}

							return {
								success: true,
								message: "Jobs enqueued for background processing.",
							};
						} catch (error) {
							this.logger.error("Error in searchWantedComics:", error);
							throw new Errors.MoleculerError(
								"Failed to search wanted comics.",
								500,
								"SEARCH_WANTED_COMICS_ERROR",
								{ error },
							);
						}
					},
				},
			},
			methods: {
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
					const job = { comic };
					try {
						await this.kafkaProducer.send({
							topic: "comic-search-jobs",
							messages: [{ value: JSON.stringify(job) }],
						});
						this.logger.info("Produced job to Kafka:", job);
					} catch (error) {
						this.logger.error("Error producing job to Kafka:", error);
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
			},
			async stopped() {
				await this.kafkaProducer.disconnect();
				this.logger.info("Kafka producer disconnected successfully.");
			},
		});
	}
}
