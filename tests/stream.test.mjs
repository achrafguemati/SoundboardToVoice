/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_SCREEN_ID, desktopCaptureConstraints, desktopCaptureSourceId, installDesktopSourceAcquire, installDisplayCaptureFallback } from "../stream.ts";

class FakeTrack {
    kind;
    label;
    stopped = false;
    readyState = "live";
    listeners = new Set();

    constructor(kind, label = kind) {
        this.kind = kind;
        this.label = label;
    }

    clone() { return new FakeTrack(this.kind, this.label); }
    stop() {
        this.stopped = true;
        this.readyState = "ended";
        for (const listener of [...this.listeners]) listener();
    }
    addEventListener(type, listener) { if (type === "ended") this.listeners.add(listener); }
    removeEventListener(type, listener) { this.listeners.delete(listener); }
}

class FakeStream {
    tracks;

    constructor(tracks = []) {
        this.tracks = [...tracks];
    }

    getTracks() { return [...this.tracks]; }
    getVideoTracks() { return this.tracks.filter(track => track.kind === "video"); }
    getAudioTracks() { return this.tracks.filter(track => track.kind === "audio"); }
    removeTrack(track) { this.tracks = this.tracks.filter(candidate => candidate !== track); }
}

const notSupported = () => new DOMException("Not supported", "NotSupportedError");
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

function setup({ enabled = true, output = () => new FakeStream([new FakeTrack("video"), new FakeTrack("audio")]) } = {}) {
    const calls = { display: [], user: [] };
    const created = [];
    const media = {
        getDisplayMedia: async constraints => {
            calls.display.push(constraints);
            throw notSupported();
        },
        getUserMedia: async constraints => {
            calls.user.push(constraints);
            const stream = output();
            created.push(stream);
            return stream;
        },
    };
    const warnings = [];
    const restore = installDisplayCaptureFallback({ media, enabled: () => enabled, logger: { warn: message => warnings.push(message) } });
    return { media, calls, created, warnings, restore };
}

test("builds a desktop capture request from Discord's constraints", () => {
    const constraints = desktopCaptureConstraints({
        audio: { echoCancellation: false },
        video: { id: "window:123:0", frameRate: 30 },
    });

    assert.deepEqual(constraints, {
        audio: { mandatory: { chromeMediaSource: "desktop" } },
        video: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: "window:123:0", maxFrameRate: 30 } },
    });
});

test("does not ask for audio when Discord did not", () => {
    const constraints = desktopCaptureConstraints({ video: { id: "screen:1:0" }, audio: false });
    assert.equal(constraints.audio, false);
    assert.equal(constraints.video.mandatory.chromeMediaSourceId, "screen:1:0");
});

test("falls back to the primary screen when no id is given", () => {
    assert.equal(desktopCaptureConstraints({ video: true }).video.mandatory.chromeMediaSourceId, DEFAULT_SCREEN_ID);
    assert.equal(desktopCaptureConstraints().video.mandatory.chromeMediaSourceId, DEFAULT_SCREEN_ID);
});

test("normalizes source ids for the legacy desktop capturer", () => {
    assert.equal(desktopCaptureSourceId("window:42"), "window:42:0");
    assert.equal(desktopCaptureSourceId("screen:1"), "screen:1:0");
    assert.equal(desktopCaptureSourceId("window:42:0"), "window:42:0");
    assert.equal(desktopCaptureSourceId("screen-handle:196717"), DEFAULT_SCREEN_ID);
    assert.equal(desktopCaptureConstraints({ video: { id: "window:42" } }).video.mandatory.chromeMediaSourceId, "window:42:0");
});

test("a rejected getDisplayMedia is rebuilt with desktop capture", async () => {
    const { media, calls, restore } = setup();

    const stream = await media.getDisplayMedia({ video: { id: "window:42:0" }, audio: { echoCancellation: false } });

    assert.equal(stream.getVideoTracks().length, 1);
    assert.equal(stream.getAudioTracks().length, 1);
    assert.equal(calls.display.length, 1);
    assert.equal(calls.user.length, 1);
    assert.equal(calls.user[0].video.mandatory.chromeMediaSourceId, "window:42:0");
    assert.deepEqual(calls.user[0].audio, { mandatory: { chromeMediaSource: "desktop" } });
    restore();
});

test("several requests share one desktop capture", async () => {
    const { media, calls, created, restore } = setup();

    const first = await media.getDisplayMedia({ video: { id: "screen:0:0" }, audio: true });
    const second = await media.getDisplayMedia({ video: { id: "screen:0:0" }, audio: true });

    assert.equal(calls.user.length, 1);
    assert.equal(created.length, 1);
    assert.notEqual(first, second);
    assert.notEqual(first.getVideoTracks()[0], second.getVideoTracks()[0]);
    assert.equal(first.getVideoTracks()[0].label, "screen:0:0");
    assert.equal(second.getVideoTracks()[0].label, "screen:0:0");
    restore();
});

test("each clone carries the source id Discord asked for", async () => {
    const { media, calls, created, restore } = setup();

    const first = await media.getDisplayMedia({ video: { id: "screen:1:0" }, audio: true });
    const second = await media.getDisplayMedia({ video: { id: "window:42:0" }, audio: true });

    assert.equal(calls.user.length, 2);
    assert.equal(calls.user[0].video.mandatory.chromeMediaSourceId, "screen:1:0");
    assert.equal(calls.user[1].video.mandatory.chromeMediaSourceId, "window:42:0");
    assert.equal(first.getVideoTracks()[0].label, "screen:1:0");
    assert.equal(second.getVideoTracks()[0].label, "window:42:0");
    assert.notEqual(created[0], created[1]);
    restore();
});

test("switching source captures the new source instead of cloning the old one", async () => {
    const { media, calls, created } = setup();

    const first = await media.getDisplayMedia({ video: { id: "screen:0:0" }, audio: true });
    const second = await media.getDisplayMedia({ video: { id: "screen:1:0" }, audio: true });

    assert.equal(calls.user.length, 2);
    assert.equal(calls.user[1].video.mandatory.chromeMediaSourceId, "screen:1:0");
    assert.equal(second.getVideoTracks()[0].label, "screen:1:0");
    assert.notEqual(created[0], created[1]);

    first.getTracks().forEach(track => track.stop());
    assert.equal(created[0].getTracks().every(track => track.stopped), true);
    assert.equal(created[1].getTracks().some(track => track.stopped), false);
    second.getTracks().forEach(track => track.stop());
    assert.equal(created[1].getTracks().every(track => track.stopped), true);
});

test("a short window source id is normalized but its clone keeps Discord's id", async () => {
    const { media, calls, restore } = setup();

    const stream = await media.getDisplayMedia({ video: { id: "window:42" }, audio: true });

    assert.equal(calls.user[0].video.mandatory.chromeMediaSourceId, "window:42:0");
    assert.equal(stream.getVideoTracks()[0].label, "window:42");
    restore();
});

test("falls back to the primary screen when the requested window cannot be captured", async () => {
    const calls = [];
    const media = {
        getDisplayMedia: async () => { throw notSupported(); },
        getUserMedia: async constraints => {
            calls.push(constraints);
            const id = constraints.video.mandatory.chromeMediaSourceId;
            if (id.startsWith("window:")) throw new DOMException("Could not start video source", "NotReadableError");
            return new FakeStream([new FakeTrack("video"), new FakeTrack("audio")]);
        },
    };
    const warnings = [];
    const restore = installDisplayCaptureFallback({
        media,
        enabled: () => true,
        logger: { warn: message => warnings.push(message) },
    });

    const stream = await media.getDisplayMedia({ video: { id: "window:42:0" }, audio: true });

    assert.deepEqual(calls.map(call => call.video.mandatory.chromeMediaSourceId), ["window:42:0", "window:42:0", DEFAULT_SCREEN_ID]);
    assert.equal(stream.getVideoTracks()[0].label, "window:42:0");
    assert.equal(warnings.filter(message => /primary screen/.test(message)).length, 1);
    restore();
});

test("a transient NotReadableError is retried before giving up", async () => {
    let attempts = 0;
    const media = {
        getDisplayMedia: async () => { throw notSupported(); },
        getUserMedia: async () => {
            attempts += 1;
            if (attempts === 1) throw new DOMException("Could not start video source", "NotReadableError");
            return new FakeStream([new FakeTrack("video")]);
        },
    };
    const restore = installDisplayCaptureFallback({ media, enabled: () => true });

    const stream = await media.getDisplayMedia({ video: true });

    assert.equal(attempts, 2);
    assert.equal(stream.getVideoTracks()[0].label, DEFAULT_SCREEN_ID);
    restore();
});

test("stopping one request keeps the shared capture alive", async () => {
    const { media, created, restore } = setup();

    const first = await media.getDisplayMedia({ video: true, audio: true });
    const second = await media.getDisplayMedia({ video: true, audio: true });
    const source = created[0];

    first.getTracks().forEach(track => track.stop());
    assert.equal(source.getTracks().some(track => track.stopped), false);

    second.getTracks().forEach(track => track.stop());
    assert.equal(source.getTracks().every(track => track.stopped), true);
    restore();
});

test("a new capture replaces a dead source", async () => {
    const { media, calls, created, restore } = setup();

    await media.getDisplayMedia({ video: true, audio: true });
    created[0].getTracks().forEach(track => track.stop());
    await media.getDisplayMedia({ video: true, audio: true });

    assert.equal(calls.user.length, 2);
    restore();
});

test("audio and silent requests use separate captures", async () => {
    const { media, calls, restore } = setup();

    await media.getDisplayMedia({ video: true, audio: true });
    await media.getDisplayMedia({ video: true, audio: false });

    assert.equal(calls.user.length, 2);
    assert.deepEqual(calls.user[0].audio, { mandatory: { chromeMediaSource: "desktop" } });
    assert.equal(calls.user[1].audio, false);
    restore();
});

test("the embedder's own capture wins when it works", async () => {
    const own = new FakeStream([new FakeTrack("video")]);
    const media = {
        getDisplayMedia: async () => own,
        getUserMedia: async () => { throw new Error("must not be called"); },
    };

    const restore = installDisplayCaptureFallback({ media, enabled: () => true });
    assert.equal(await media.getDisplayMedia({ video: true }), own);
    restore();
});

test("turning the setting off keeps Discord's original failure", async () => {
    const { media, calls, restore } = setup({ enabled: false });

    await assert.rejects(() => media.getDisplayMedia({ video: true }), { name: "NotSupportedError" });
    assert.equal(calls.user.length, 0);
    restore();
});

test("a failing desktop capture surfaces its own error", async () => {
    const media = {
        getDisplayMedia: async () => { throw notSupported(); },
        getUserMedia: async () => { throw new Error("capture failed"); },
    };

    const restore = installDisplayCaptureFallback({ media, enabled: () => true });
    await assert.rejects(() => media.getDisplayMedia({ video: true }), /capture failed/);
    restore();
});

test("restoring puts the original method back", async () => {
    const original = async () => new FakeStream([]);
    const media = { getDisplayMedia: original, getUserMedia: async () => new FakeStream([]) };

    const restore = installDisplayCaptureFallback({ media, enabled: () => true });
    assert.notEqual(media.getDisplayMedia, original);
    restore();
    assert.equal(media.getDisplayMedia, original);
});

test("a missing getDisplayMedia is left alone", () => {
    const media = { getUserMedia: async () => new FakeStream([]) };
    const restore = installDisplayCaptureFallback({ media, enabled: () => true });
    assert.equal(typeof restore, "function");
    restore();
});

function engineSetup({ enabled = true, present = false, connected = true, acquireError = null, acquireDelay = 0 } = {}) {
    const calls = { acquire: [], original: [], release: [] };
    const tracks = [new FakeTrack("video"), new FakeTrack("audio")];
    const entry = { id: "Screen", stream: new FakeStream(tracks) };
    const pool = {
        entries: new Map(),
        get(id) {
            const found = this.entries.get(id);
            this.entries.delete(id);
            return found;
        },
        release(input) { calls.release.push(input); this.entries.set(input.id, input); },
        async acquire(description, withAudio) {
            calls.acquire.push({ description, withAudio });
            if (acquireDelay > 0) await new Promise(resolve => setTimeout(resolve, acquireDelay));
            if (acquireError != null) throw acquireError;
            this.entries.set(entry.id, entry);
            return entry;
        },
    };
    if (present) pool.entries.set("screen:0:0", entry);
    const input = {
        desktop: null,
        applied: 0,
        setDesktop(next) { this.applied += 1; this.desktop = next; },
    };
    const connection = { input };
    const engine = {
        desktopInputPool: pool,
        findConnection: () => (connected ? connection : undefined),
        eachConnection(callback) { callback(connection); },
        setGoLiveSource(source, context) {
            calls.original.push({ source, context });
            const id = source?.desktopDescription?.id;
            const pooled = typeof id === "string" ? pool.get(id) : undefined;
            if (pooled != null) this.connection.input.setDesktop(pooled);
        },
        connection,
    };
    const warnings = [];
    const restore = installDesktopSourceAcquire({
        engine,
        enabled: () => enabled,
        logger: { warn: message => warnings.push(message) },
        waitForConnectionMs: 40,
    });
    return { engine, pool, calls, warnings, tracks, entry, input, connection, restore };
}

const source = { desktopDescription: { id: "screen:0:0", soundshareId: 12345 }, quality: { frameRate: 30 } };

test("a source already in the pool goes straight to the engine", () => {
    const { engine, calls, restore } = engineSetup({ present: true });

    engine.setGoLiveSource(source, "stream");

    assert.equal(calls.original.length, 1);
    assert.equal(calls.acquire.length, 0);
    assert.equal(calls.original[0].source.desktopDescription.id, "Screen");
    restore();
});

test("a missing source is acquired before the stream starts", async () => {
    const { engine, calls, restore } = engineSetup();

    engine.setGoLiveSource(source, "stream");
    await tick();

    assert.equal(calls.acquire.length, 1);
    assert.equal(calls.acquire[0].withAudio, true);
    assert.equal(calls.acquire[0].description, source.desktopDescription);
    assert.equal(calls.original.length, 1);
    assert.equal(calls.original[0].source.desktopDescription.id, "Screen");
    assert.equal(calls.original[0].context, "stream");
    restore();
});

test("sound off does not capture system audio", async () => {
    const { engine, calls, restore } = engineSetup();

    engine.setGoLiveSource({ desktopDescription: { id: "screen:0:0" } }, "stream");
    await tick();

    assert.equal(calls.acquire[0].withAudio, false);
    restore();
});

test("repeated go-live requests reuse the applied capture", async () => {
    const { engine, calls, input, restore } = engineSetup();

    engine.setGoLiveSource(source, "stream");
    await tick();
    engine.setGoLiveSource(source, "stream");
    engine.setGoLiveSource({ ...source, quality: { frameRate: 60 } }, "stream");

    assert.equal(calls.acquire.length, 1);
    assert.equal(calls.original.length, 3);
    // Re-applying the entry the connection already has must not destroy and rebuild it.
    assert.equal(input.applied, 1);
    restore();
});

test("a stop during acquisition discards the stale capture", async () => {
    const { engine, calls, tracks, restore } = engineSetup({ acquireDelay: 30 });

    engine.setGoLiveSource(source, "stream");
    engine.setGoLiveSource(null, "stream");
    await new Promise(resolve => setTimeout(resolve, 120));

    // The stop is not forwarded: it would renegotiate right before the connection closes.
    assert.equal(calls.original.length, 0);
    assert.ok(tracks.every(track => track.stopped));
    restore();
});

test("stopping a live stream keeps the video attached until the connection closes", async () => {
    const { engine, calls, input, tracks, restore } = engineSetup();

    engine.setGoLiveSource(source, "stream");
    await tick();
    assert.equal(input.applied, 1);

    engine.setGoLiveSource(null, "stream");

    assert.equal(calls.original.length, 1);
    assert.equal(input.applied, 1);
    assert.ok(tracks.every(track => !track.stopped));

    restore();
    assert.ok(tracks.every(track => track.stopped));
});

test("turning the setting off keeps Discord's empty pool behaviour", async () => {
    const { engine, calls, restore } = engineSetup({ enabled: false });

    engine.setGoLiveSource(source, "stream");
    await tick();

    assert.equal(calls.acquire.length, 0);
    assert.equal(calls.original.length, 1);
    restore();
});

test("a capture that never reaches the engine is stopped", async () => {
    const { engine, calls, tracks, restore } = engineSetup({ connected: false });

    engine.setGoLiveSource(source, "stream");
    await new Promise(resolve => setTimeout(resolve, 250));

    assert.equal(calls.original.length, 0);
    assert.ok(tracks.every(track => track.stopped));
    restore();
});

test("a failed capture is logged and the stream keeps Discord's behaviour", async () => {
    const { engine, calls, warnings, restore } = engineSetup({ acquireError: new Error("no capture") });

    engine.setGoLiveSource(source, "stream");
    await tick();

    assert.equal(calls.original.length, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /screen capture/);
    restore();
});

test("a source without a desktop description is left alone", () => {
    const { engine, calls, restore } = engineSetup();

    engine.setGoLiveSource({}, "stream");

    assert.equal(calls.acquire.length, 0);
    assert.equal(calls.original.length, 1);
    restore();
});

test("uninstalling restores the original method", () => {
    const { engine, calls, restore } = engineSetup();
    const wrapper = engine.setGoLiveSource;

    restore();

    assert.notEqual(engine.setGoLiveSource, wrapper);
    restore();
});

test("an engine without a pool is left alone", () => {
    const restore = installDesktopSourceAcquire({ engine: { setGoLiveSource() { } }, enabled: () => true });
    assert.equal(typeof restore, "function");
    restore();
});
import { installMediaEnginePatch } from "../stream.ts";

function fakeEngine() {
    const calls = { acquire: [], original: 0 };
    const entry = { id: "Screen", stream: new FakeStream([new FakeTrack("video")]) };
    const engine = {
        desktopInputPool: {
            entries: new Map(),
            get(id) { const found = this.entries.get(id); this.entries.delete(id); return found; },
            release(input) { this.entries.set(input.id, input); },
            async acquire(description, withAudio) {
                calls.acquire.push({ description, withAudio });
                this.entries.set(entry.id, entry);
                return entry;
            },
        },
        findConnection: () => ({}),
        setGoLiveSource() { calls.original++; },
    };
    return { engine, calls };
}

test("patches the engine the store already has", async () => {
    const { engine, calls } = fakeEngine();
    const store = { engine, getMediaEngine() { return this.engine; } };

    const restore = installMediaEnginePatch({ store, enabled: () => true, waitForConnectionMs: 20 });
    store.getMediaEngine().setGoLiveSource({ desktopDescription: { id: "screen:0:0" } }, "stream");
    await tick();

    assert.equal(calls.acquire.length, 1);
    assert.equal(calls.original, 1);
    restore();
});

test("patches engines the store creates later", async () => {
    const store = { engine: fakeEngine().engine, getMediaEngine() { return this.engine; } };
    const restore = installMediaEnginePatch({ store, enabled: () => true, waitForConnectionMs: 20 });

    const replacement = fakeEngine();
    store.engine = replacement.engine;
    store.getMediaEngine().setGoLiveSource({ desktopDescription: { id: "screen:1:0" } }, "stream");
    await tick();

    assert.equal(replacement.calls.acquire.length, 1);
    restore();
});

test("uninstalling restores the accessor and every engine method", () => {
    const store = { engine: fakeEngine().engine, getMediaEngine() { return this.engine; } };
    const originalAccessor = store.getMediaEngine;
    const originalMethod = store.engine.setGoLiveSource;

    const restore = installMediaEnginePatch({ store, enabled: () => true });
    assert.notEqual(store.getMediaEngine, originalAccessor);
    assert.notEqual(store.engine.setGoLiveSource, originalMethod);

    restore();
    assert.equal(store.getMediaEngine, originalAccessor);
    assert.equal(store.engine.setGoLiveSource, originalMethod);
});

test("a store without getMediaEngine is left alone", () => {
    const restore = installMediaEnginePatch({ store: {}, enabled: () => true });
    assert.equal(typeof restore, "function");
    restore();
});
