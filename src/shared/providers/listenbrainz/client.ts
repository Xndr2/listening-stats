/**
 * ListenBrainz public API.
 *
 * Reads are public for users whose listens are public, so no token is needed.
 * The Spotify connection is set up on listenbrainz.org (Settings → Music
 * services): their server polls the Spotify account, so phone, desktop and web
 * plays all end up in ListenBrainz without an export.
 *
 * The API asks clients to stay around one request per second; the helpers
 * below pace paging and retry a rate-limited response once or twice.
 */
import { V2_KEYS } from "../../constants/storage-keys";
import { getJson, HttpError } from "../../net/http";

export const LB_BASE = "https://api.listenbrainz.org/1";

export interface ListenBrainzConfig {
	username: string;
	connectedAt?: number;
}

export function readListenBrainzConfig(): ListenBrainzConfig | null {
	try {
		const raw = localStorage.getItem(V2_KEYS.LISTENBRAINZ_CONFIG);
		if (!raw) return null;
		const c = JSON.parse(raw) as Partial<ListenBrainzConfig>;
		if (typeof c.username !== "string" || !c.username) return null;
		return { username: c.username, connectedAt: c.connectedAt };
	} catch {
		return null;
	}
}

export function writeListenBrainzConfig(c: ListenBrainzConfig | null): void {
	if (c) localStorage.setItem(V2_KEYS.LISTENBRAINZ_CONFIG, JSON.stringify(c));
	else localStorage.removeItem(V2_KEYS.LISTENBRAINZ_CONFIG);
}

/** ListenBrainz usernames: letters, digits, _ - . (2..64). */
export function isValidLbUsername(u: string): boolean {
	return /^[A-Za-z0-9_.-]{2,64}$/.test(u.trim());
}

// --- response shapes -------------------------------------------------------

export interface LbAdditionalInfo {
	duration_ms?: number;
	/** Spotify track URL (or spotify: URI, depending on the submitter). */
	spotify_id?: string;
	recording_mbid?: string;
	artist_mbids?: string[];
	release_mbid?: string;
	submission_client?: string;
}

export interface LbListen {
	listened_at: number;
	recording_msid?: string;
	track_metadata: {
		track_name: string;
		artist_name: string;
		release_name?: string;
		additional_info?: LbAdditionalInfo;
	};
	user_name?: string;
}

export interface LbListensPayload {
	payload: {
		count: number;
		listens: LbListen[];
		latest_listen_ts?: number;
		oldest_listen_ts?: number;
		user_id?: string;
	};
}

export interface LbStatsArtist {
	artist_name: string;
	listen_count: number;
	artist_mbid?: string;
}

export interface LbStatsRecording {
	track_name: string;
	artist_name: string;
	release_name?: string;
	listen_count: number;
	recording_mbid?: string;
}

export interface LbStatsRelease {
	release_name: string;
	artist_name: string;
	listen_count: number;
	release_mbid?: string;
}

export interface LbListeningActivity {
	from_ts: number;
	to_ts: number;
	listen_count: number;
	time_range?: string;
}

export interface LbDailyActivity {
	daily_activity?: Record<string, Array<{ hour: number; listen_count: number }>>;
}

// --- requests --------------------------------------------------------------

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true },
		);
	});

async function lbGet<T>(path: string, params: Record<string, string | number> = {}, signal?: AbortSignal): Promise<T> {
	const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
	const url = `${LB_BASE}${path}${qs.size ? `?${qs}` : ""}`;
	for (let attempt = 0; ; attempt++) {
		try {
			return await getJson<T>(url, { signal });
		} catch (e) {
			if (!(e instanceof HttpError)) throw e;
			if (e.kind === "rate-limited" && attempt < 3) {
				await sleep(e.retryAfterMs ?? 1500 * (attempt + 1), signal);
				continue;
			}
			if (e.kind === "server" && attempt < 2) {
				await sleep(800 * (attempt + 1), signal);
				continue;
			}
			if (e.kind === "not-found") throw new HttpError("not-found", "ListenBrainz doesn't know that user");
			if (e.kind === "auth")
				throw new HttpError("auth", "ListenBrainz refused access. Make your listens public in ListenBrainz settings.");
			throw e;
		}
	}
}

/** Checks a username and returns the canonical spelling ListenBrainz uses. */
export async function fetchLbUser(username: string, signal?: AbortSignal): Promise<string> {
	const u = username.trim();
	if (!isValidLbUsername(u)) throw new HttpError("not-found", "That doesn't look like a ListenBrainz username");
	const body = await lbGet<LbListensPayload>(`/user/${encodeURIComponent(u)}/listens`, { count: 1 }, signal);
	return body?.payload?.user_id ?? u;
}

export interface LbRange {
	listens: LbListen[];
	/** True when the page cap was hit before reaching the start of the window. */
	partial: boolean;
	/** Oldest listen timestamp actually fetched (ms). */
	oldestMs?: number;
}

/** The newest listens, for the "Recently played" widget. */
export async function fetchRecentListens(username: string, count: number, signal?: AbortSignal): Promise<LbListen[]> {
	const body = await lbGet<LbListensPayload>(`/user/${encodeURIComponent(username)}/listens`, { count }, signal);
	return (body?.payload?.listens ?? []).filter((l) => l.listened_at > 0);
}

const PAGE_SIZE = 1000;

/** Listens in [startMs, endMs), newest first from the API, paged back in time. */
export async function listensInRange(
	username: string,
	startMs: number,
	endMs: number,
	signal?: AbortSignal,
	maxPages = 40,
): Promise<LbRange> {
	const out: LbListen[] = [];
	let cursorSec = Math.floor(endMs / 1000) + 1; // max_ts is exclusive
	let oldestSec = cursorSec;
	let partial = false;
	for (let page = 0; page < maxPages; page++) {
		if (page > 0) await sleep(150, signal);
		const body = await lbGet<LbListensPayload>(
			`/user/${encodeURIComponent(username)}/listens`,
			{ count: PAGE_SIZE, max_ts: cursorSec },
			signal,
		);
		const listens = body?.payload?.listens ?? [];
		if (listens.length === 0) break;
		for (const l of listens) {
			const ms = l.listened_at * 1000;
			oldestSec = Math.min(oldestSec, l.listened_at);
			if (ms >= startMs && ms < endMs) out.push(l);
		}
		if (listens.length < PAGE_SIZE) break;
		if (oldestSec * 1000 <= startMs) break;
		if (page === maxPages - 1) {
			partial = true;
			break;
		}
		cursorSec = oldestSec; // exclusive: earlier listens only
	}
	return { listens: out, partial, oldestMs: oldestSec * 1000 };
}

export async function lbStats<T>(
	username: string,
	path: string,
	params: Record<string, string | number> = {},
	signal?: AbortSignal,
): Promise<T> {
	try {
		const body = await lbGet<{ payload?: T }>(`/stats/user/${encodeURIComponent(username)}/${path}`, params, signal);
		return body?.payload ?? ({} as T);
	} catch (e) {
		// Stats endpoints answer 204 while a user has no data for the range.
		if (e instanceof HttpError && e.kind === "bad-response") return {} as T;
		throw e;
	}
}

/** Spotify track URI from the many shapes `spotify_id` comes in. */
export function spotifyTrackUri(value: string | undefined): string {
	const s = value?.trim();
	if (!s) return "";
	if (/^spotify:track:[A-Za-z0-9]+$/.test(s)) return s;
	if (/^[A-Za-z0-9]{22}$/.test(s)) return `spotify:track:${s}`;
	const m = s.match(/(?:open\.spotify\.com\/track\/|spotify:track:)([A-Za-z0-9]+)/);
	return m ? `spotify:track:${m[1]}` : "";
}
