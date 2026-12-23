/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Screen sharing on the WebRTC media engine.
//
// With Force WebRTC, Discord captures the stream with navigator.mediaDevices.getDisplayMedia.
// Electron has no display-media handler in Discord, so that call rejects with NotSupportedError
// and the stream dies: video stays black and Discord reports error 1001 (stream-soundshare-failed).
// The native engine does not use this path, which is why screen sharing only breaks with the switch.
//
// The browser's legacy desktop capture still works in Electron, audio and video in one request,
// so the fallback rebuilds the stream from it. Window source ids need a trailing ":0" for the
// legacy capturer, and if a particular window cannot be captured the primary screen is used
// instead so the stream starts with video. The audio is the system mix rather than one
// application's, which is the trade-off documented in the README.

export interface MediaDevicesLike {
    getDisplayMedia(constraints?: DisplayMediaStreamOptions): Promise<MediaStream>;
    getUserMedia(constraints?: MediaStreamConstraints): Promise<MediaStream>;
}

export interface LoggerLike {
    warn(message: string, error?: unknown): void;
}

export interface DisplayCaptureFallbackOptions {
    media: MediaDevicesLike;
    /** Checked on every capture, so turning the setting off applies without a restart. */
    enabled: () => boolean;
    logger?: LoggerLike;
}

interface SharedCapture {
    stream: MediaStream;
    /** Each cloned request adds one per track; the device stops when all of them are stopped. */
    outstanding: number;
}

export const DEFAULT_SCREEN_ID = "screen:0:0";

/** The desktop source id Discord asked for, e.g. screen:0:0. */
export function desktopSourceId(constraints?: DisplayMediaStreamOptions): string {
    const video = constraints?.video;
    const id = typeof video === "object" && video != null ? (video as { id?: unknown }).id : undefined;
    return typeof id === "string" && id.length > 0 ? id : DEFAULT_SCREEN_ID;
}

/** Convert Discord's source id into the id Chromium's legacy desktop capture expects. */
export function desktopCaptureSourceId(sourceId: string): string {
    // Discord can send "window:123" without the stream index; the legacy capturer only
    // accepts "window:123:0" and rejects the short form with AbortError: Invalid state.
    if (/^(?:screen|window):\d+$/.test(sourceId)) return `${sourceId}:0`;
    // Discord's own screen handles are not understood by the legacy capturer; use the
    // primary screen instead of failing the whole stream.
    if (/^screen-handle:\d+$/.test(sourceId)) return DEFAULT_SCREEN_ID;
    return sourceId;
}

function desktopCaptureConstraintsForSource(sourceId: string, withAudio: boolean): MediaStreamConstraints {
    return {
        audio: withAudio ? { mandatory: { chromeMediaSource: "desktop" } } : false,
        video: {
            mandatory: {
                chromeMediaSource: "desktop",
                chromeMediaSourceId: sourceId,
                // Discord asks for 30 fps; keep the request the same shape it would have sent
                maxFrameRate: 30,
            },
        },
    } as unknown as MediaStreamConstraints;
}

/** Turn Discord's getDisplayMedia request into a legacy desktop capture request. */
export function desktopCaptureConstraints(constraints?: DisplayMediaStreamOptions): MediaStreamConstraints {
    return desktopCaptureConstraintsForSource(
        desktopCaptureSourceId(desktopSourceId(constraints)),
        Boolean(constraints?.audio),
    );
}

/**
 * Patch getDisplayMedia so a rejected request falls back to desktop capture.
 * Returns the function that restores the original method.
 */
export function installDisplayCaptureFallback({
    media,
    enabled,
    logger,
}: DisplayCaptureFallbackOptions): () => void {
    if (typeof media.getDisplayMedia !== "function") return () => { };

    const original = media.getDisplayMedia;

    // Discord asks for the same screen several times per share (preview, go-live, quality
    // change). Every request used to open its own desktop capture, which overruns the capture
    // pipeline and can take the renderer down while a stream is stopped. Keep one capture per
    // kind and hand out clones, so each caller can stop its own tracks without affecting the
    // others; the device itself stops when the last clone is stopped.
    // Keyed by the actual source being captured (and whether system audio is included), so
    // switching screen/window creates a fresh capture instead of cloning the previous source.
    const captures = new Map<string, SharedCapture>();

    function captureKey(sourceId: string, withAudio: boolean): string {
        return `${withAudio ? "audio" : "video"}:${sourceId}`;
    }

    function isLive(stream: MediaStream): boolean {
        const track = stream.getVideoTracks()[0];
        return track != null && track.readyState !== "ended";
    }

    function stopCapture(capture: SharedCapture): void {
        for (const [key, candidate] of captures) {
            if (candidate === capture) captures.delete(key);
        }
        capture.stream.getTracks().forEach(track => track.stop());
    }

    function release(capture: SharedCapture): void {
        capture.outstanding -= 1;
        if (capture.outstanding <= 0) stopCapture(capture);
    }

    function clone(capture: SharedCapture, sourceId: string): MediaStream {
        const tracks = capture.stream.getTracks().map(track => {
            // Clones keep the label Discord uses as the capture id, and stopping one does not
            // stop the other requests or the shared device.
            const copy = typeof track.clone === "function" ? track.clone() : track;
            // A clone copies the label of the device, not the id Discord asked for, so the
            // engine would pool it under "Screen" and never find it again by "screen:0:0".
            if (copy.kind === "video") Object.defineProperty(copy, "label", { value: sourceId, configurable: true });
            let released = false;
            const finish = () => {
                if (released) return;
                released = true;
                release(capture);
            };

            const stop = copy.stop.bind(copy);
            copy.stop = () => {
                stop();
                finish();
            };
            copy.addEventListener?.("ended", finish);
            return copy;
        });

        capture.outstanding += tracks.length;

        const Stream = capture.stream.constructor as new (tracks: MediaStreamTrack[]) => MediaStream;
        return new Stream(tracks);
    }

    async function captureWithRetry(sourceId: string, withAudio: boolean): Promise<MediaStream> {
        let lastError: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                return await media.getUserMedia(desktopCaptureConstraintsForSource(sourceId, withAudio));
            } catch (error) {
                lastError = error;
                const name = (error as { name?: string } | null)?.name;
                // The previous capture can still be closing while Discord switches source;
                // NotReadableError/AbortError then succeed on a quick retry.
                if (attempt === 0 && (name === "NotReadableError" || name === "AbortError")) {
                    await new Promise(resolve => setTimeout(resolve, 100));
                    continue;
                }
                break;
            }
        }
        throw lastError;
    }

    async function fallbackCapture(constraints?: DisplayMediaStreamOptions): Promise<MediaStream> {
        const withAudio = Boolean(constraints?.audio);
        const requestedId = desktopSourceId(constraints);
        const captureSourceId = desktopCaptureSourceId(requestedId);
        const candidates = captureSourceId === DEFAULT_SCREEN_ID
            ? [captureSourceId]
            : [captureSourceId, DEFAULT_SCREEN_ID];

        let capture: SharedCapture | undefined;
        let lastError: unknown;

        for (const sourceId of candidates) {
            const key = captureKey(sourceId, withAudio);
            const existing = captures.get(key);
            if (existing != null) {
                if (isLive(existing.stream)) {
                    capture = existing;
                    if (sourceId !== captureSourceId) {
                        logger?.warn("Requested capture is unavailable, capturing the primary screen instead", lastError);
                    }
                    break;
                }
                stopCapture(existing);
            }

            try {
                const stream = await captureWithRetry(sourceId, withAudio);
                capture = { stream, outstanding: 0 };
                captures.set(key, capture);
                if (sourceId !== captureSourceId) {
                    logger?.warn("Requested capture is unavailable, capturing the primary screen instead", lastError);
                }
                break;
            } catch (error) {
                lastError = error;
            }
        }

        if (capture == null) throw lastError;
        return clone(capture, requestedId);
    }

    async function getDisplayMedia(constraints?: DisplayMediaStreamOptions): Promise<MediaStream> {
        try {
            // If the embedder ever supports it, its own capture (window/app picker) is better.
            return await original.call(media, constraints);
        } catch (error) {
            if (!enabled()) throw error;
            logger?.warn("Display capture is unavailable on this engine, falling back to desktop capture", error);
            return fallbackCapture(constraints);
        }
    }

    media.getDisplayMedia = getDisplayMedia;
    return () => {
        if (media.getDisplayMedia === getDisplayMedia) media.getDisplayMedia = original;
        for (const capture of [...captures.values()]) stopCapture(capture);
    };
}

// The WebRTC engine does not capture on go-live. It expects the screen source to sit in
// desktopInputPool already, put there by the preview or picker step, and setGoLiveSource
// silently returns when the pool has no entry: the stream starts with no video track at all,
// which the user sees as a black stream with no error. The desktop picker used here never
// acquires the source, so the plugin has to do it.

export interface DesktopInputLike {
    id: string;
    stream?: MediaStream;
}

export interface DesktopInputPoolLike {
    /** One-shot: returns the entry and removes it from the pool. */
    get(id: string): DesktopInputLike | undefined;
    /** Puts an entry back into the pool. */
    release?(input: DesktopInputLike): void;
    acquire(description: Record<string, unknown>, withAudio?: boolean): Promise<DesktopInputLike>;
}

export interface DesktopInputConsumerLike {
    desktop?: DesktopInputLike | null;
    setDesktop?(input: DesktopInputLike | null): void;
}

export interface ConnectionLike {
    input?: DesktopInputConsumerLike;
}

type SetDesktop = NonNullable<DesktopInputConsumerLike["setDesktop"]>;

export interface MediaEngineLike {
    desktopInputPool?: DesktopInputPoolLike;
    findConnection?(context: unknown): unknown;
    eachConnection?(callback: (connection: ConnectionLike) => void, context?: unknown): void;
    setGoLiveSource?(source: unknown, context: unknown): void;
}

export interface DesktopSourceAcquireOptions {
    engine: MediaEngineLike | undefined;
    /** Checked on every go-live, so turning the setting off applies without a restart. */
    enabled: () => boolean;
    logger?: LoggerLike;
    /** How long to wait for the stream connection to exist before giving up. */
    waitForConnectionMs?: number;
}

interface GoLiveSource {
    desktopDescription?: Record<string, unknown> & { id?: unknown; soundshareId?: unknown };
}

/**
 * Make the WebRTC engine acquire the desktop source before starting a stream.
 * Returns the function that restores the original method.
 */
export function installDesktopSourceAcquire({
    engine,
    enabled,
    logger,
    waitForConnectionMs = 5000,
}: DesktopSourceAcquireOptions): () => void {
    const pool = engine?.desktopInputPool;
    if (engine == null || pool == null || typeof engine.setGoLiveSource !== "function") return () => { };

    const original = engine.setGoLiveSource;
    // Without release() a pooled entry cannot be handed to the engine twice, so only cache then.
    const canReuse = typeof pool.release === "function";

    let stopped = false;
    const entries = new Map<string, DesktopInputLike>();
    const requests = new Map<string, Promise<DesktopInputLike>>();
    // Discord asks for the same source several times (preview, go-live, quality). The newest
    // request owns the work; older ones must not apply a stale capture afterwards.
    const generations = new Map<unknown, number>();
    const active = new Map<unknown, string | null>();
    const patchedInputs = new Map<DesktopInputConsumerLike, { wrapper: SetDesktop; original: SetDesktop; }>();

    function isLive(entry: DesktopInputLike): boolean {
        const track = entry.stream?.getVideoTracks()[0];
        return track != null && track.readyState !== "ended";
    }

    function stopInput(entry: DesktopInputLike): void {
        entry.stream?.getTracks().forEach(track => track.stop());
    }

    function discard(requestedId: string, entry: DesktopInputLike): void {
        if (entries.get(requestedId) === entry) entries.delete(requestedId);
        const pooled = pool!.get(entry.id);
        if (pooled != null && pooled !== entry) stopInput(pooled);
        stopInput(entry);
    }

    function cached(id: string): DesktopInputLike | undefined {
        const entry = entries.get(id);
        if (entry == null) return;
        if (isLive(entry)) return entry;
        entries.delete(id);
    }

    function acquire(id: string, description: Record<string, unknown>): Promise<DesktopInputLike> {
        const existing = requests.get(id);
        if (existing != null) return existing;

        const request = pool!.acquire(description, Boolean(description.soundshareId)).then(entry => {
            requests.delete(id);
            entries.set(id, entry);
            return entry;
        }, error => {
            requests.delete(id);
            throw error;
        });
        requests.set(id, request);
        return request;
    }

    // Re-applying the entry Discord already has destroys its own tracks (setDesktop calls
    // destroyStreams), which is how three captures per share turned into three track swaps.
    function patchConnections(): void {
        engine!.eachConnection?.(connection => {
            const input = connection.input;
            const setDesktop = input?.setDesktop;
            if (input == null || typeof setDesktop !== "function" || patchedInputs.has(input)) return;

            const wrapper: SetDesktop = function (this: DesktopInputConsumerLike, entry) {
                if (this.desktop === entry) return;
                return setDesktop.call(this, entry);
            };
            input.setDesktop = wrapper;
            patchedInputs.set(input, { wrapper, original: setDesktop });
        });
    }

    engine.setGoLiveSource = function (source: GoLiveSource | null, context: unknown) {
        patchConnections();

        const generation = (generations.get(context) ?? 0) + 1;
        generations.set(context, generation);

        const wasStreaming = active.get(context) != null;
        active.set(context, null);

        const description = source?.desktopDescription;
        const requestedId = description?.id;
        if (stopped || source == null || !enabled() || description == null || typeof requestedId !== "string") {
            // Removing the video track starts a renegotiation at the exact moment Discord
            // tears the stream connection down. The pending offer races the teardown and
            // crashes the media thread, so the track stays until the connection is destroyed.
            if (source == null && wasStreaming && enabled()) return;
            return original.call(this, source, context);
        }

        active.set(context, requestedId);

        if (canReuse) {
            // Every capture that reports the same id would be a second desktop grab, so reuse
            // the one already applied and let the connection skip the duplicate setDesktop.
            const entry = cached(requestedId);
            if (entry != null) {
                const pooled = pool.get(requestedId);
                if (pooled != null && pooled !== entry) stopInput(pooled);
                pool.release!(entry);
                return original.call(this, { ...source, desktopDescription: { ...description, id: entry.id } }, context);
            }

            // A source acquired by Discord itself (quick share) is already waiting in the pool.
            const pooled = pool.get(requestedId);
            if (pooled != null) {
                if (isLive(pooled)) {
                    pool.release!(pooled);
                    entries.set(requestedId, pooled);
                    return original.call(this, { ...source, desktopDescription: { ...description, id: pooled.id } }, context);
                }
                stopInput(pooled);
            }
        }

        void (async () => {
            let entry: DesktopInputLike;
            try {
                entry = await acquire(requestedId, description);
            } catch (error) {
                logger?.warn("Failed to prepare the screen capture for the stream", error);
                return;
            }

            if (stopped) {
                discard(requestedId, entry);
                return;
            }

            if (generations.get(context) !== generation) {
                // A newer go-live replaced this request. Keep the capture only when that newer
                // request asks for the same source, otherwise it is recording for nobody.
                if (active.get(context) !== requestedId) discard(requestedId, entry);
                return;
            }

            const deadline = Date.now() + waitForConnectionMs;
            while (!stopped && engine.findConnection != null && engine.findConnection(context) == null && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }

            if (stopped || !enabled() || generations.get(context) !== generation || engine.findConnection?.(context) == null) {
                discard(requestedId, entry);
                return;
            }

            // The engine keys pool entries by the id the capture reports; the clone carries the
            // id Discord asked for, so the pool lookup inside the engine now succeeds.
            original.call(engine, { ...source, desktopDescription: { ...description, id: entry.id } }, context);
        })().catch(error => logger?.warn("Failed to prepare the screen capture for the stream", error));
    };

    return () => {
        stopped = true;
        for (const [id, entry] of entries) {
            const pooled = pool.get(id);
            if (pooled != null && pooled !== entry) stopInput(pooled);
            stopInput(entry);
        }
        entries.clear();
        for (const [input, patch] of patchedInputs) {
            if (input.setDesktop === patch.wrapper) input.setDesktop = patch.original;
        }
        patchedInputs.clear();
        engine.setGoLiveSource = original;
    };
}
export interface MediaEngineStoreLike {
    getMediaEngine?: () => MediaEngineLike;
}

export interface MediaEnginePatchOptions {
    store: MediaEngineStoreLike | undefined;
    enabled: () => boolean;
    logger?: LoggerLike;
    waitForConnectionMs?: number;
}

/**
 * Patch every engine the store hands out, including engines created after start().
 * Returns the function that restores the store and every patched engine.
 */
export function installMediaEnginePatch({
    store,
    enabled,
    logger,
    waitForConnectionMs,
}: MediaEnginePatchOptions): () => void {
    if (store == null || typeof store.getMediaEngine !== "function") return () => { };

    // The method lives on the prototype of the singleton store, so patching it covers every
    // caller, including Discord code that goes through getMediaEngine() after start().
    const prototype = Object.getPrototypeOf(store) as MediaEngineStoreLike | null;
    const holder: MediaEngineStoreLike = prototype != null && typeof prototype.getMediaEngine === "function"
        ? prototype
        : store;
    const original = holder.getMediaEngine!;
    const installed = new Map<MediaEngineLike, () => void>();

    const patch = (engine: MediaEngineLike | undefined) => {
        if (engine == null || installed.has(engine)) return;
        installed.set(engine, installDesktopSourceAcquire({ engine, enabled, logger, waitForConnectionMs }));
    };

    const wrapper = function (this: unknown) {
        const engine = original.call(this);
        patch(engine);
        return engine;
    };

    holder.getMediaEngine = wrapper;

    try {
        patch(original.call(store));
    } catch { /* the store decides when it is ready to build an engine */ }

    return () => {
        if (holder.getMediaEngine === wrapper) holder.getMediaEngine = original;
        for (const remove of installed.values()) remove();
        installed.clear();
    };
}
