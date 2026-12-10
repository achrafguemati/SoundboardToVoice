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

    async function getDisplayMedia(constraints?: DisplayMediaStreamOptions): Promise<MediaStream> {
        try {
            // If the embedder ever supports it, its own capture (window/app picker) is better.
            return await original.call(media, constraints);
        } catch (error) {
            if (!enabled()) throw error;
            logger?.warn("Display capture is unavailable on this engine, falling back to desktop capture", error);
            return media.getUserMedia(desktopCaptureConstraints(constraints));
        }
    }

    media.getDisplayMedia = getDisplayMedia;
    return () => {
        if (media.getDisplayMedia === getDisplayMedia) media.getDisplayMedia = original;
    };
}
