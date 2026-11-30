/**
 * Connects the tracker reducer to Spotify: player events in, database writes
 * out. Writes run one at a time so an update never overtakes its insert.
 */
import { LOG_PREFIX } from "../shared/constants/app";
import { type TrackerHealth, V3_KEYS } from "../shared/constants/storage-keys";
import { captureError } from "../shared/errors/capture";
import { getSetting, playThresholdMs } from "../shared/settings/registry";
import { addPlayEvent, recentPlayEvents, updatePlaytime } from "../shared/storage/play-events";
import {
	type Effect,
	initialState,
	type ResumedPlay,
	step,
	type TrackerEvent,
	type TrackerSettings,
	type TrackerState,
	type TrackMeta,
} from "../shared/tracker/reducer";
import type { PlayEvent } from "../shared/types/play-event";
import { spotifyImageUrl } from "../shared/util/spotify-image";

const TICK_MS = 2000;
/** A track coming back further in than this after a restart is the same play continuing. */
const RESUME_MIN_POSITION_MS = 5000;
const RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;

let state: TrackerState = initialState;
let privateSession = false;
const health: TrackerHealth = {
	startedAt: Date.now(),
	lastEventAt: 0,
	lastWriteAt: 0,
	lastError: null,
	privateSession,
};

function saveHealth(): void {
	try {
		localStorage.setItem(V3_KEYS.TRACKER_HEALTH, JSON.stringify(health));
	} catch {
		// non-essential
	}
}

function settings(): TrackerSettings {
	return {
		paused: getSetting("trackingPaused"),
		skipRepeats: getSetting("skipRepeats"),
		excludePodcasts: getSetting("excludePodcasts"),
		respectPrivateSession: getSetting("respectPrivateSession"),
		thresholdFor: playThresholdMs,
	};
}

function currentMeta(): TrackMeta | null {
	const item = Spicetify.Player.data?.item;
	if (!item?.uri) return null;
	const md = item.metadata ?? {};
	return {
		uri: item.uri,
		name: item.name || md.title || "",
		artistName: md.artist_name ?? "",
		artistUri: md.artist_uri ?? "",
		albumName: md.album_title ?? "",
		albumUri: md.album_uri ?? "",
		albumArt: spotifyImageUrl(md.image_url),
		durationMs: item.duration?.milliseconds ?? Spicetify.Player.getDuration() ?? 0,
		kind: item.type ?? "track",
		provider: item.provider ?? "",
	};
}

// --- resuming after a restart ---------------------------------------------

/**
 * Spotify reopens on the track it closed on, at the same position; without
 * this the rest of that track would be saved as a second play. The newest
 * play row is the one to continue: IndexedDB, not localStorage, because a
 * killed Spotify loses the last seconds of localStorage writes.
 */
let resumable: PlayEvent | undefined;
/** How far the player position may be from the row's saved time (seeks, the last unsaved seconds). */
const RESUME_SLACK_MS = 30_000;

function takeResume(uri: string, positionMs: number): ResumedPlay | undefined {
	const p = resumable;
	resumable = undefined; // only the first track after startup can continue a play
	if (!p?.id || p.type === "skip" || p.trackUri !== uri || positionMs < RESUME_MIN_POSITION_MS) return undefined;
	if (Date.now() - (p.endedAt || p.startedAt) > RESUME_MAX_AGE_MS) return undefined;
	// Same track twice in a row: the newest row is the earlier, finished run.
	if (positionMs < p.playedMs - RESUME_SLACK_MS) return undefined;
	const key = state.nextKey;
	idByKey.set(key, p.id);
	return { key, startedAt: p.startedAt, listenedMs: p.playedMs };
}

/** How often the open play's heard time is written while it plays. */
const SAVE_PLAYING_MS = 15_000;
let lastProgressSave = 0;

/** Keeps the open play row's time current, so a restart continues from about where it was. */
function saveProgress(): void {
	const cur = state.current;
	const now = Date.now();
	if (cur?.recordKey == null || cur.playingSince === null || now - lastProgressSave < SAVE_PLAYING_MS) return;
	const id = idByKey.get(cur.recordKey);
	if (id == null) return;
	lastProgressSave = now;
	const heard = cur.listenedMs + (now - cur.playingSince);
	const ms = cur.meta.durationMs > 0 ? Math.min(heard, cur.meta.durationMs) : heard;
	queue = queue.then(() => updatePlaytime(id, ms, now)).catch(() => {});
}

// --- effect runner ---------------------------------------------------------

const idByKey = new Map<number, number | null>();
let queue: Promise<void> = Promise.resolve();

async function runEffect(fx: Effect): Promise<void> {
	if (fx.type === "insert") {
		const id = await addPlayEvent(fx.event);
		// Skips are final; only plays get a later update.
		if (fx.event.type !== "skip") idByKey.set(fx.key, id);
	} else {
		const id = idByKey.get(fx.key);
		idByKey.delete(fx.key);
		// null = the insert was a duplicate; nothing to update
		if (id != null) await updatePlaytime(id, fx.playedMs, fx.endedAt);
	}
	health.lastWriteAt = Date.now();
}

function enqueue(effects: Effect[]): void {
	for (const fx of effects) {
		queue = queue
			.then(() => runEffect(fx))
			.catch((err) => {
				health.lastError = err instanceof Error ? err.message : String(err);
				void captureError(err, "extension", "handled", "tracker");
			})
			.finally(saveHealth);
	}
}

function dispatch(event: TrackerEvent): void {
	try {
		const out = step(state, event, { now: Date.now(), settings: settings(), privateSession });
		state = out.state;
		health.lastEventAt = Date.now();
		if (out.effects.length) enqueue(out.effects);
	} catch (err) {
		void captureError(err, "extension", "handled", "tracker");
	}
}

function onSongChange(): void {
	const meta = currentMeta();
	if (!meta) {
		dispatch({ type: "stop" });
		return;
	}
	const positionMs = Spicetify.Player.getProgress();
	dispatch({
		type: "trackStart",
		meta,
		isPaused: Spicetify.Player.data?.isPaused ?? false,
		positionMs,
		resume: takeResume(meta.uri, positionMs),
	});
}

function onPlayPause(): void {
	dispatch({ type: Spicetify.Player.data?.isPaused ? "pause" : "resume" });
}

function onProgress(): void {
	dispatch({ type: "progress", positionMs: Spicetify.Player.getProgress() });
}

/**
 * Resolves once Spotify has reported the private-session state (it does so
 * asynchronously right after subscribing), or after a short timeout, so the
 * track playing at startup isn't judged before we know.
 */
function watchPrivateSession(): Promise<void> {
	const api = Spicetify.Platform?.PrivateSessionAPI;
	return new Promise((resolve) => {
		const done = setTimeout(resolve, 3000);
		try {
			if (!api?.subscribeToPrivateSession) {
				clearTimeout(done);
				resolve();
				return;
			}
			api.subscribeToPrivateSession((on: boolean) => {
				privateSession = !!on;
				health.privateSession = privateSession;
				saveHealth();
				clearTimeout(done);
				resolve();
			});
		} catch (err) {
			console.warn(`${LOG_PREFIX} private session state unavailable`, err);
			clearTimeout(done);
			resolve();
		}
	});
}

export async function startTracker(): Promise<void> {
	await watchPrivateSession();
	resumable = await recentPlayEvents(1)
		.then((rows) => rows[0])
		.catch(() => undefined);
	Spicetify.Player.addEventListener("songchange", onSongChange);
	Spicetify.Player.addEventListener("onplaypause", onPlayPause);
	Spicetify.Player.addEventListener("onprogress", onProgress);
	setInterval(() => {
		dispatch({ type: "tick" });
		saveProgress();
	}, TICK_MS);
	// Spotify quitting: the threshold insert has already happened for any
	// counted track; this records the final playtime if the write gets through.
	window.addEventListener("pagehide", () => dispatch({ type: "stop" }));
	onSongChange();
	saveHealth();
}
