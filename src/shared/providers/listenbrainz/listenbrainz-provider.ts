/**
 * ListenBrainz through the provider contract.
 *
 * All-time answers use ListenBrainz's stats endpoints, so a large library
 * doesn't need hundreds of pages. Every other period is built from raw listens
 * with the same [start, end) local-time windows as the other sources, which
 * keeps "last month" and "last 4 weeks" exact.
 *
 * ListenBrainz has no skips, genres or per-play listened time: `playedMs` is
 * the track length when the submitter passed one, and ranking is by plays.
 */
import type { RankMode } from "../../settings/registry";
import { norm, withSpotify } from "../../spotify/resolve";
import type { PlayEvent } from "../../types/play-event";
import { type Aggregate, addRows, emptyAggregate, ranked } from "../local/aggregate";
import { dateKey, PERIOD_IDS, windowDays } from "../periods";
import type { DayCount, Provider, RecentPlay, TopAlbum, TopArtist, TopTrack } from "../types";
import {
	fetchRecentListens,
	type LbDailyActivity,
	type LbListen,
	type LbListeningActivity,
	type LbStatsArtist,
	type LbStatsRecording,
	type LbStatsRelease,
	lbStats,
	listensInRange,
	readListenBrainzConfig,
	spotifyTrackUri,
} from "./client";

/** 40k listens is plenty for a month; a 6-month window of a very heavy user may be partial. */
const WINDOW_PAGES = 40;
/** 26-week heatmap: 60k listens. */
const HEATMAP_PAGES = 60;
const CACHE_MS = 2 * 60_000;
const ALL_TIME_MS = 5 * 60_000;

function cfg(): { username: string } {
	const c = readListenBrainzConfig();
	if (!c) throw new Error("ListenBrainz isn't connected");
	return c;
}

// --- raw listens -> play rows ---------------------------------------------

function toRow(l: LbListen): PlayEvent {
	const md = l.track_metadata;
	const info = md.additional_info;
	const duration = typeof info?.duration_ms === "number" && info.duration_ms > 0 ? info.duration_ms : 0;
	const spotify = spotifyTrackUri(info?.spotify_id);
	const trackUri =
		spotify ||
		(info?.recording_mbid
			? `listenbrainz:recording:${info.recording_mbid}`
			: `listenbrainz:track:${norm(md.track_name)}|${norm(md.artist_name)}`);
	const startedAt = l.listened_at * 1000;
	return {
		trackUri,
		trackName: md.track_name,
		artistName: md.artist_name,
		artistUri: "",
		albumName: md.release_name ?? "",
		albumUri: info?.release_mbid ? `listenbrainz:release:${info.release_mbid}` : "",
		durationMs: duration,
		playedMs: duration,
		startedAt,
		endedAt: startedAt + duration,
		type: "play",
	};
}

interface RangeData {
	agg: Aggregate;
	partial: boolean;
	oldestMs?: number;
	byDay: Map<string, { count: number; ms: number }>;
}

const rangeCache = new Map<string, { at: number; p: Promise<RangeData> }>();

/** Window ends that follow "now" share one cache entry for five minutes. */
function stableEnd(end: number): number {
	return Math.abs(Date.now() - end) < 120_000 ? Math.ceil(end / 300_000) * 300_000 : end;
}

function rangeData(start: number, end: number, maxPages: number, signal?: AbortSignal): Promise<RangeData> {
	const { username } = cfg();
	const to = stableEnd(end);
	const key = `${username}|${start}|${to}|${maxPages}`;
	const hit = rangeCache.get(key);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.p;
	const p = (async () => {
		const { listens, partial, oldestMs } = await listensInRange(username, start, to, signal, maxPages);
		const rows = listens.map(toRow);
		const agg = emptyAggregate();
		addRows(agg, rows);
		const byDay = new Map<string, { count: number; ms: number }>();
		for (const r of rows) {
			const k = dateKey(r.startedAt);
			const d = byDay.get(k);
			if (d) {
				d.count++;
				d.ms += r.playedMs;
			} else byDay.set(k, { count: 1, ms: r.playedMs });
		}
		return { agg, partial, oldestMs, byDay };
	})();
	p.catch(() => {
		if (rangeCache.get(key)?.p === p) rangeCache.delete(key);
	});
	rangeCache.set(key, { at: Date.now(), p });
	if (rangeCache.size > 24) rangeCache.delete(rangeCache.keys().next().value as string);
	return p;
}

// --- all-time stats --------------------------------------------------------

interface AllTimeData {
	plays: number;
	firstTs?: number;
	uniqueArtists?: number;
	uniqueTracks?: number;
	hourly: number[];
	weekday: number[];
}

/** Monday = 0 ... Sunday = 6, matching the rest of the app. */
const WEEKDAY: Record<string, number> = {
	Monday: 0,
	Tuesday: 1,
	Wednesday: 2,
	Thursday: 3,
	Friday: 4,
	Saturday: 5,
	Sunday: 6,
};

let allTimeCache: { at: number; username: string; p: Promise<AllTimeData> } | null = null;

function allTime(signal?: AbortSignal): Promise<AllTimeData> {
	const { username } = cfg();
	if (allTimeCache && allTimeCache.username === username && Date.now() - allTimeCache.at < ALL_TIME_MS)
		return allTimeCache.p;
	const p = (async () => {
		const [act, daily, artists, recordings] = await Promise.all([
			lbStats<{ listening_activity?: LbListeningActivity[]; from_ts?: number }>(
				username,
				"listening-activity",
				{ range: "all_time" },
				signal,
			),
			lbStats<LbDailyActivity>(username, "daily-activity", { range: "all_time" }, signal).catch(() => undefined),
			lbStats<{ total_artist_count?: number }>(username, "artists", { range: "all_time", count: 1 }, signal).catch(
				() => undefined,
			),
			lbStats<{ total_recording_count?: number }>(
				username,
				"recordings",
				{ range: "all_time", count: 1 },
				signal,
			).catch(() => undefined),
		]);
		const hourly = Array<number>(24).fill(0);
		const weekday = Array<number>(7).fill(0);
		for (const [day, hours] of Object.entries(daily?.daily_activity ?? {})) {
			const wi = WEEKDAY[day];
			if (wi === undefined) continue;
			for (const h of hours) {
				if (h.hour < 0 || h.hour >= 24) continue;
				hourly[h.hour] += h.listen_count || 0;
				weekday[wi] += h.listen_count || 0;
			}
		}
		const activities = act.listening_activity ?? [];
		const plays = activities.reduce((s, x) => s + (x.listen_count || 0), 0);
		const first = activities.find((x) => x.listen_count > 0)?.from_ts ?? act.from_ts;
		return {
			plays,
			firstTs: first,
			uniqueArtists: artists?.total_artist_count,
			uniqueTracks: recordings?.total_recording_count,
			hourly,
			weekday,
		};
	})();
	p.catch(() => {
		if (allTimeCache?.p === p) allTimeCache = null;
	});
	allTimeCache = { at: Date.now(), username, p };
	return p;
}

let topRecordingsCache: { at: number; username: string; p: Promise<LbStatsRecording[]> } | null = null;

function topRecordings(signal?: AbortSignal): Promise<LbStatsRecording[]> {
	const { username } = cfg();
	if (
		topRecordingsCache &&
		topRecordingsCache.username === username &&
		Date.now() - topRecordingsCache.at < ALL_TIME_MS
	)
		return topRecordingsCache.p;
	const p = lbStats<{ recordings?: LbStatsRecording[] }>(
		username,
		"recordings",
		{ range: "all_time", count: 1000 },
		signal,
	).then((r) => r.recordings ?? []);
	p.catch(() => {
		if (topRecordingsCache?.p === p) topRecordingsCache = null;
	});
	topRecordingsCache = { at: Date.now(), username, p };
	return p;
}

function findCount(agg: Aggregate, track: { uri: string; name: string; artistName: string }): number | null {
	if (track.uri.startsWith("spotify:")) {
		const t = agg.tracks.get(track.uri);
		if (t) return t.count;
	}
	const n = norm(track.name);
	const a = norm(track.artistName.split(",")[0] ?? "");
	for (const t of agg.tracks.values()) {
		if (norm(t.name) === n && norm(t.artistName.split(",")[0] ?? "") === a) return t.count;
	}
	return null;
}

/**
 * Raw aggregation for all-time. ListenBrainz computes its stats on a daily
 * schedule, so a brand-new account (or a day with fresh listens) can still
 * answer all-time from the listens themselves instead of showing zero.
 */
let allTimeRangeCache: { at: number; username: string; p: Promise<RangeData> } | null = null;
const ALL_TIME_RANGE_MS = 30 * 60_000;

function allTimeRange(signal?: AbortSignal): Promise<RangeData> {
	const { username } = cfg();
	if (
		allTimeRangeCache &&
		allTimeRangeCache.username === username &&
		Date.now() - allTimeRangeCache.at < ALL_TIME_RANGE_MS
	)
		return allTimeRangeCache.p;
	const p = rangeData(0, stableEnd(Date.now() + 1), HEATMAP_PAGES, signal);
	p.catch(() => {
		if (allTimeRangeCache?.p === p) allTimeRangeCache = null;
	});
	allTimeRangeCache = { at: Date.now(), username, p };
	return p;
}

function trackRows(agg: Aggregate, rank: RankMode, limit: number): Promise<TopTrack[]> {
	return withSpotify(
		"track",
		ranked(agg.tracks.values(), rank, limit).map((t, i) => ({
			rank: i + 1,
			uri: t.uri.startsWith("spotify:") ? t.uri : "",
			name: t.name,
			artistName: t.artistName,
			artistUri: t.artistUri || undefined,
			albumName: t.albumName || undefined,
			albumUri: t.albumUri.startsWith("spotify:") ? t.albumUri : undefined,
			image: t.image,
			count: t.count,
			durationMs: t.ms || undefined,
		})),
		undefined,
		true,
	);
}

function artistRows(agg: Aggregate, rank: RankMode, limit: number): Promise<TopArtist[]> {
	return withSpotify(
		"artist",
		ranked(agg.artists.values(), rank, limit).map((r, i) => ({
			rank: i + 1,
			uri: r.uri.startsWith("spotify:") ? r.uri : "",
			name: r.name,
			count: r.count,
			durationMs: r.ms || undefined,
		})),
		undefined,
		true,
	);
}

function albumRows(agg: Aggregate, rank: RankMode, limit: number): Promise<TopAlbum[]> {
	return withSpotify(
		"album",
		ranked(agg.albums.values(), rank, limit).map((r, i) => ({
			rank: i + 1,
			uri: r.uri.startsWith("spotify:") ? r.uri : "",
			name: r.name,
			artistName: r.artistName,
			image: r.image,
			count: r.count,
			durationMs: r.ms || undefined,
		})),
		undefined,
		true,
	);
}

// --- provider --------------------------------------------------------------

export const listenBrainzProvider: Provider = {
	id: "listenbrainz",
	name: "ListenBrainz",
	periods: [...PERIOD_IDS],
	perItemCounts: () => true,
	// All-time stats carry play counts but no listening time; keep plays as the measure.
	rankByMinutes: () => false,

	async summary(a) {
		if (a.window.id === "all-time") {
			const d = await allTime(a.signal);
			if (d.plays > 0)
				return {
					plays: d.plays,
					uniqueArtists: d.uniqueArtists,
					uniqueTracks: d.uniqueTracks,
					windowDays: d.firstTs ? windowDays(a.window, d.firstTs * 1000) : 1,
				};
			// Stats haven't been computed yet: aggregate the listens we can fetch.
			const w = await allTimeRange(a.signal);
			const agg = w.agg;
			const durationMs = agg.durationMs > 0 ? agg.durationMs : undefined;
			return {
				plays: agg.plays,
				durationMs,
				uniqueTracks: agg.tracks.size,
				uniqueArtists: agg.artists.size,
				activeDays: agg.days.size,
				windowDays: windowDays(a.window, w.oldestMs),
			};
		}
		const [cur, prev] = await Promise.all([
			rangeData(a.window.start, a.window.end, WINDOW_PAGES, a.signal),
			a.window.previous
				? rangeData(a.window.previous.start, a.window.previous.end, WINDOW_PAGES, a.signal)
				: Promise.resolve(undefined),
		]);
		const agg = cur.agg;
		const durationMs = agg.durationMs > 0 ? agg.durationMs : undefined;
		return {
			plays: agg.plays,
			durationMs,
			previousDurationMs: durationMs !== undefined ? prev?.agg.durationMs : undefined,
			uniqueTracks: agg.tracks.size,
			uniqueArtists: agg.artists.size,
			activeDays: agg.days.size,
			windowDays: windowDays(a.window),
		};
	},

	async topTracks(a) {
		const { username } = cfg();
		if (a.window.id === "all-time") {
			const p = await lbStats<{ recordings?: LbStatsRecording[] }>(
				username,
				"recordings",
				{ range: "all_time", count: a.limit },
				a.signal,
			);
			const rows: TopTrack[] = (p.recordings ?? []).map((r, i) => ({
				rank: i + 1,
				uri: "",
				name: r.track_name,
				artistName: r.artist_name,
				albumName: r.release_name,
				count: r.listen_count,
			}));
			if (rows.length > 0) return withSpotify("track", rows, undefined, true);
			return trackRows((await allTimeRange(a.signal)).agg, a.rank, a.limit);
		}
		const w = await rangeData(a.window.start, a.window.end, WINDOW_PAGES, a.signal);
		return trackRows(w.agg, a.rank, a.limit);
	},

	async topArtists(a) {
		const { username } = cfg();
		if (a.window.id === "all-time") {
			const p = await lbStats<{ artists?: LbStatsArtist[] }>(
				username,
				"artists",
				{ range: "all_time", count: a.limit },
				a.signal,
			);
			const rows: TopArtist[] = (p.artists ?? []).map((r, i) => ({
				rank: i + 1,
				uri: "",
				name: r.artist_name,
				count: r.listen_count,
			}));
			if (rows.length > 0) return withSpotify("artist", rows, undefined, true);
			return artistRows((await allTimeRange(a.signal)).agg, a.rank, a.limit);
		}
		const w = await rangeData(a.window.start, a.window.end, WINDOW_PAGES, a.signal);
		return artistRows(w.agg, a.rank, a.limit);
	},

	async topAlbums(a) {
		const { username } = cfg();
		if (a.window.id === "all-time") {
			const p = await lbStats<{ releases?: LbStatsRelease[] }>(
				username,
				"releases",
				{ range: "all_time", count: a.limit },
				a.signal,
			);
			const rows: TopAlbum[] = (p.releases ?? []).map((r, i) => ({
				rank: i + 1,
				uri: "",
				name: r.release_name,
				artistName: r.artist_name,
				count: r.listen_count,
			}));
			if (rows.length > 0) return withSpotify("album", rows, undefined, true);
			return albumRows((await allTimeRange(a.signal)).agg, a.rank, a.limit);
		}
		const w = await rangeData(a.window.start, a.window.end, WINDOW_PAGES, a.signal);
		return albumRows(w.agg, a.rank, a.limit);
	},

	async recent({ limit, signal }) {
		const { username } = cfg();
		const listens = await fetchRecentListens(username, limit + 1, signal);
		const rows: RecentPlay[] = listens.slice(0, limit).map((l) => ({
			uri: spotifyTrackUri(l.track_metadata.additional_info?.spotify_id),
			name: l.track_metadata.track_name,
			artistName: l.track_metadata.artist_name,
			playedAt: l.listened_at * 1000,
		}));
		return withSpotify("track", rows, undefined, true);
	},

	async hourly(a) {
		if (a.window.id === "all-time") {
			const d = await allTime(a.signal);
			if (d.plays > 0) return { counts: d.hourly, durationMs: Array<number>(24).fill(0) };
			const w = await allTimeRange(a.signal);
			return { counts: w.agg.hourCounts, durationMs: w.agg.hourMs, partial: w.partial };
		}
		const w = await rangeData(a.window.start, a.window.end, WINDOW_PAGES, a.signal);
		return { counts: w.agg.hourCounts, durationMs: w.agg.hourMs, partial: w.partial };
	},

	async weekday(a) {
		if (a.window.id === "all-time") {
			const d = await allTime(a.signal);
			if (d.plays > 0) return { counts: d.weekday, durationMs: Array<number>(7).fill(0) };
			const w = await allTimeRange(a.signal);
			return { counts: w.agg.weekdayCounts, durationMs: w.agg.weekdayMs, partial: w.partial };
		}
		const w = await rangeData(a.window.start, a.window.end, WINDOW_PAGES, a.signal);
		return { counts: w.agg.weekdayCounts, durationMs: w.agg.weekdayMs, partial: w.partial };
	},

	async daily({ days, signal }) {
		const today = new Date();
		const first = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
		// One cache entry per hour: the heatmap doesn't need minute precision.
		const end = Math.ceil(Date.now() / 3_600_000) * 3_600_000;
		const w = await rangeData(first.getTime(), end, HEATMAP_PAGES, signal);
		const oldestDay = w.partial && w.oldestMs !== undefined ? dateKey(w.oldestMs) : "";
		const out: DayCount[] = [];
		for (let i = 0; i < days; i++) {
			const date = dateKey(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i).getTime());
			const d = w.byDay.get(date);
			out.push({
				date,
				count: d?.count ?? 0,
				durationMs: d?.ms ?? 0,
				...(oldestDay && date < oldestDay ? { unknown: true } : {}),
			});
		}
		return out;
	},

	async playCount({ track, window, signal }) {
		if (window) {
			const w = await rangeData(window.start, window.end, WINDOW_PAGES, signal);
			return findCount(w.agg, track);
		}
		const recordings = await topRecordings(signal);
		const n = norm(track.name);
		const a = norm(track.artistName.split(",")[0] ?? "");
		const hit = recordings.find((r) => norm(r.track_name) === n && norm(r.artist_name.split(",")[0] ?? "") === a);
		if (hit) return hit.listen_count;
		// A brand-new account has no computed recording stats yet.
		if (recordings.length === 0) return findCount((await allTimeRange(signal)).agg, track);
		return null;
	},
};
