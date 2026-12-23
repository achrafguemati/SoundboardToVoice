/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Discord's browser WebRTC engine parses the local offer and reports H264 before VP8.
// Electron's WebRTC sender can decode H264 but cannot encode it, so the voice server picks
// H264 and the browser connection sends no video frames (screen share is black for viewers).
// Advertise the codecs the sender can actually encode, with VP8 first when H264 is decode-only.

export interface CodecEntryLike {
    type: string;
    name: string;
    priority: number;
    payloadType?: number | null;
    rtxPayloadType?: number | null;
    encode?: boolean;
    decode?: boolean;
}

export interface CodecCapabilitiesLike {
    codecs?: ReadonlyArray<{ mimeType?: string; }>;
}

export interface CodecConnectionLike {
    codecs?: CodecEntryLike[] | null;
    emit?(event: unknown, ...args: unknown[]): unknown;
    parseLocalDescription?(): { codecs?: CodecEntryLike[]; } & Record<string, unknown>;
    setCodecs?(audioCodec: string, videoCodec: string, ...rest: unknown[]): unknown;
}

export interface CodecEngineLike {
    connect?(...args: unknown[]): CodecConnectionLike | null | undefined;
    eachConnection?(callback: (connection: CodecConnectionLike) => void, context?: unknown): void;
}

export interface CodecEngineStoreLike {
    getMediaEngine?: () => CodecEngineLike | undefined;
}

export interface CodecLoggerLike {
    warn?(message: string, error?: unknown): void;
    info?(message: string, ...args: unknown[]): void;
}

export interface CodecCompatibilityOptions {
    engine: CodecEngineLike | undefined;
    enabled: () => boolean;
    logger?: CodecLoggerLike;
    getSenderCapabilities?: () => CodecCapabilitiesLike | null | undefined;
    getReceiverCapabilities?: () => CodecCapabilitiesLike | null | undefined;
}

export interface CodecCompatibilityStoreOptions {
    store: CodecEngineStoreLike | undefined;
    enabled: () => boolean;
    logger?: CodecLoggerLike;
    getSenderCapabilities?: () => CodecCapabilitiesLike | null | undefined;
    getReceiverCapabilities?: () => CodecCapabilitiesLike | null | undefined;
}

/** Turn RTCRtpSender/RTCRtpReceiver capabilities into upper-case codec names such as VP8 or H264. */
export function videoCodecNames(capabilities: CodecCapabilitiesLike | null | undefined): Set<string> {
    const names = new Set<string>();
    for (const codec of capabilities?.codecs ?? []) {
        const mimeType = codec.mimeType ?? "";
        if (!mimeType.toLowerCase().startsWith("video/")) continue;
        const name = mimeType.slice("video/".length).split(/[;\s]/)[0]?.toUpperCase();
        if (name) names.add(name);
    }
    return names;
}

/**
 * Keep only the video codecs the sender can encode first and give the server explicit
 * encode/decode flags. Audio entries and codec payloads are left untouched.
 */
export function preferEncodableVideoCodecs<T extends CodecEntryLike>(
    codecs: T[],
    encodable: ReadonlySet<string>,
    decodable?: ReadonlySet<string>,
): T[] {
    if (!Array.isArray(codecs) || codecs.length === 0 || encodable.size === 0) return codecs;
    if (!codecs.some(codec => codec.type === "video")) return codecs;

    const audio = codecs.filter(codec => codec.type !== "video");
    const videos = codecs
        .map((codec, index) => ({ codec, index }))
        .filter(entry => entry.codec.type === "video")
        .map(entry => ({ ...entry, encode: encodable.has(entry.codec.name.toUpperCase()) }))
        .sort((a, b) => (a.encode === b.encode ? a.index - b.index : a.encode ? -1 : 1));

    const hasDecodeCapabilities = decodable != null && decodable.size > 0;
    const orderedVideos = videos.map(({ codec, encode }, index) => ({
        ...codec,
        priority: index + 1,
        encode,
        decode: hasDecodeCapabilities ? decodable.has(codec.name.toUpperCase()) : true,
    }));

    return [...audio, ...orderedVideos] as T[];
}

function readCodecCapabilities(getCapabilities: ((kind: "video") => RTCRtpCapabilities | null) | undefined): CodecCapabilitiesLike | null | undefined {
    try {
        return getCapabilities?.("video");
    } catch {
        return undefined;
    }
}

function currentSenderCapabilities(): CodecCapabilitiesLike | null | undefined {
    return typeof RTCRtpSender !== "undefined" ? readCodecCapabilities(RTCRtpSender.getCapabilities) : undefined;
}

function currentReceiverCapabilities(): CodecCapabilitiesLike | null | undefined {
    return typeof RTCRtpReceiver !== "undefined" ? readCodecCapabilities(RTCRtpReceiver.getCapabilities) : undefined;
}

/**
 * Make every browser WebRTC connection advertise a sender-encodable video codec.
 * Native engine connections are skipped because they do not expose SDP methods.
 */
export function installCodecCompatibility({
    engine,
    enabled,
    logger,
    getSenderCapabilities = currentSenderCapabilities,
    getReceiverCapabilities = currentReceiverCapabilities,
}: CodecCompatibilityOptions): () => void {
    if (engine == null) return () => { };

    const patchedConnections = new WeakSet<object>();
    const loggedConnections = new WeakSet<object>();
    const cleanups: Array<() => void> = [];

    function fixCodecs(codecs: CodecEntryLike[], connection: CodecConnectionLike): CodecEntryLike[] {
        if (!enabled()) return codecs;
        const encodable = videoCodecNames(getSenderCapabilities());
        if (encodable.size === 0) return codecs;
        const decodable = videoCodecNames(getReceiverCapabilities());
        const fixed = preferEncodableVideoCodecs(codecs, encodable, decodable);
        if (!loggedConnections.has(connection)) {
            const before = codecs.filter(codec => codec.type === "video").map(codec => `${codec.name}:${codec.priority}`);
            const after = fixed.filter(codec => codec.type === "video").map(codec => `${codec.name}:${codec.priority}:${codec.encode ? "encode" : "decode"}`);
            if (before.join(",") !== after.join(",")) {
                loggedConnections.add(connection);
                logger?.info?.(`Advertising WebRTC video codecs supported by the sender: ${after.join(", ")}`);
            }
        }
        return fixed;
    }

    function patchConnection(connection: CodecConnectionLike | null | undefined): void {
        if (connection == null || typeof connection !== "object") return;
        if (patchedConnections.has(connection)) return;
        if (typeof connection.parseLocalDescription !== "function" || typeof connection.emit !== "function") return;
        patchedConnections.add(connection);

        const originalParseLocalDescription = connection.parseLocalDescription;
        const originalEmit = connection.emit;
        const originalSetCodecs = connection.setCodecs;

        const parseWrapper = function (this: CodecConnectionLike) {
            const result = originalParseLocalDescription.call(this);
            if (result != null && Array.isArray(result.codecs)) {
                result.codecs = fixCodecs(result.codecs, this);
            }
            return result;
        };
        connection.parseLocalDescription = parseWrapper;

        const emitWrapper = function (this: CodecConnectionLike, event: unknown, ...args: unknown[]) {
            const [kind, payload] = args;
            if (enabled() && kind === "webrtc" && payload != null && typeof payload === "object") {
                const data = payload as { codecs?: unknown; };
                if (Array.isArray(data.codecs)) {
                    args[1] = { ...data, codecs: fixCodecs(data.codecs as CodecEntryLike[], this) };
                }
            }
            return originalEmit.call(this, event, ...args);
        };
        connection.emit = emitWrapper;

        let setCodecsWrapper: CodecConnectionLike["setCodecs"];
        if (typeof originalSetCodecs === "function") {
            setCodecsWrapper = function (this: CodecConnectionLike, audioCodec: string, videoCodec: string, ...rest: unknown[]) {
                let chosen = videoCodec;
                if (enabled() && typeof videoCodec === "string" && Array.isArray(this.codecs)) {
                    const encodable = videoCodecNames(getSenderCapabilities());
                    if (encodable.size > 0 && !encodable.has(videoCodec.toUpperCase())) {
                        const fixed = preferEncodableVideoCodecs(this.codecs, encodable, videoCodecNames(getReceiverCapabilities()));
                        const fallback = fixed.find(codec => codec.type === "video" && codec.encode);
                        if (fallback != null && fallback.name !== videoCodec) {
                            logger?.info?.(`WebRTC sender cannot encode ${videoCodec}, using ${fallback.name}`);
                            chosen = fallback.name;
                        }
                    }
                }
                return originalSetCodecs.call(this, audioCodec, chosen, ...rest);
            };
            connection.setCodecs = setCodecsWrapper;
        }

        cleanups.push(() => {
            if (connection.parseLocalDescription === parseWrapper) connection.parseLocalDescription = originalParseLocalDescription;
            if (connection.emit === emitWrapper) connection.emit = originalEmit;
            if (setCodecsWrapper != null && connection.setCodecs === setCodecsWrapper) connection.setCodecs = originalSetCodecs;
        });
    }

    function patchExistingConnections(): void {
        engine!.eachConnection?.(connection => patchConnection(connection));
    }

    const originalConnect = engine.connect;
    let connectWrapper: CodecEngineLike["connect"];
    if (typeof originalConnect === "function") {
        const hadOwnConnect = Object.prototype.hasOwnProperty.call(engine, "connect");
        connectWrapper = function (this: CodecEngineLike, ...args: unknown[]) {
            const connection = originalConnect.apply(this, args);
            patchConnection(connection);
            return connection;
        };
        engine.connect = connectWrapper;
        cleanups.push(() => {
            if (engine.connect !== connectWrapper) return;
            if (hadOwnConnect) engine.connect = originalConnect;
            else delete engine.connect;
        });
    }

    patchExistingConnections();

    return () => {
        while (cleanups.length > 0) cleanups.pop()!();
    };
}

/** Patch the engine store too, so an engine built after start() is covered as well. */
export function installCodecCompatibilityForStore(options: CodecCompatibilityStoreOptions): () => void {
    const { store, logger } = options;
    if (store == null || typeof store.getMediaEngine !== "function") return () => { };

    const prototype = Object.getPrototypeOf(store) as CodecEngineStoreLike | null;
    const holder = prototype != null && typeof prototype.getMediaEngine === "function" ? prototype : store;
    const original = holder.getMediaEngine!;
    const installed = new Map<CodecEngineLike, () => void>();
    let stopped = false;

    function patch(engine: CodecEngineLike | undefined): void {
        if (engine == null || installed.has(engine)) return;
        installed.set(engine, installCodecCompatibility({ ...options, engine }));
    }

    const wrapper = function (this: CodecEngineStoreLike) {
        let engine: CodecEngineLike | undefined;
        try {
            engine = original.call(this);
            return engine;
        } finally {
            if (!stopped) patch(engine);
        }
    };

    holder.getMediaEngine = wrapper;

    try {
        patch(original.call(store));
    } catch (error) {
        logger?.warn?.("Failed to prepare WebRTC codec compatibility", error);
    }

    return () => {
        stopped = true;
        if (holder.getMediaEngine === wrapper) holder.getMediaEngine = original;
        for (const remove of installed.values()) remove();
        installed.clear();
    };
}
