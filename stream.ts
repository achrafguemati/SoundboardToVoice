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
// so the fallback rebuilds the stream from it. Chromium ignores the window id on Windows and
// captures the primary screen, and the audio is the system mix rather than one application's,
// which is the trade-off documented in the README.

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

/** Turn Discord's getDisplayMedia request into a legacy desktop capture request. */
export function desktopCaptureConstraints(constraints?: DisplayMediaStreamOptions): MediaStreamConstraints {
    const video = constraints?.video;
    const id = typeof video === "object" && video != null ? (video as { id?: unknown }).id : undefined;
    const sourceId = typeof id === "string" && id.length > 0 ? id : DEFAULT_SCREEN_ID;

    return {
        audio: constraints?.audio ? { mandatory: { chromeMediaSource: "desktop" } } : false,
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
    const captures = new Map<boolean, SharedCapture>();

    function isLive(stream: MediaStream): boolean {
        const track = stream.getVideoTracks()[0];
        return track != null && track.readyState !== "ended";
    }

    function stopCapture(capture: SharedCapture): void {
        for (const [withAudio, candidate] of captures) {
            if (candidate === capture) captures.delete(withAudio);
        }
        capture.stream.getTracks().forEach(track => track.stop());
    }

    function release(capture: SharedCapture): void {
        capture.outstanding -= 1;
        if (capture.outstanding <= 0) stopCapture(capture);
    }

    function clone(capture: SharedCapture): MediaStream {
        const tracks = capture.stream.getTracks().map(track => {
            // Clones keep the label Discord uses as the capture id, and stopping one does not
            // stop the other requests or the shared device.
            const copy = typeof track.clone === "function" ? track.clone() : track;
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

    async function fallbackCapture(constraints?: DisplayMediaStreamOptions): Promise<MediaStream> {
        const withAudio = Boolean(constraints?.audio);
        let capture = captures.get(withAudio);

        if (capture == null || !isLive(capture.stream)) {
            if (capture != null) stopCapture(capture);
            capture = {
                stream: await media.getUserMedia(desktopCaptureConstraints(constraints)),
                outstanding: 0,
            };
            captures.set(withAudio, capture);
        }

        return clone(capture);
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

export interface MediaEngineLike {
    desktopInputPool?: DesktopInputPoolLike;
    findConnection?(context: unknown): unknown;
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
    let stopped = false;
    let pending: DesktopInputLike | undefined;

    // The pool's get() removes the entry, so an existence check has to put it straight back.
    function peek(id: string): DesktopInputLike | undefined {
        const entry = pool.get(id);
        if (entry != null) pool.release?.(entry);
        return entry;
    }

    engine.setGoLiveSource = function (source: GoLiveSource | null, context: unknown) {
        if (stopped || source == null || !enabled()) return original.call(this, source, context);

        const description = source.desktopDescription;
        const requestedId = description?.id;
        if (description == null || typeof requestedId !== "string") return original.call(this, source, context);
        if (peek(requestedId) != null) return original.call(this, source, context);

        void (async () => {
            // The engine keys pool entries by the id the capture reports, which is not always
            // the id Discord asked for, so the source is re-keyed to the entry we got back.
            const entry = await pool.acquire(description, Boolean(description.soundshareId));
            pending = entry;

            const deadline = Date.now() + waitForConnectionMs;
            while (!stopped && engine.findConnection != null && engine.findConnection(context) == null && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }

            if (stopped || !enabled() || engine.findConnection?.(context) == null) {
                // Nobody will take this capture: stop it instead of leaving the screen recorded.
                entry.stream?.getTracks().forEach(track => track.stop());
                pool.get(entry.id);
                pending = undefined;
                return;
            }

            pending = undefined;
            original.call(engine, { ...source, desktopDescription: { ...description, id: entry.id } }, context);
        })().catch(error => logger?.warn("Failed to prepare the screen capture for the stream", error));
    };

    return () => {
        stopped = true;
        // A capture that never reached the engine must not keep running.
        pending?.stream?.getTracks().forEach(track => track.stop());
        pending = undefined;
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
