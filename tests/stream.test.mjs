/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_SCREEN_ID, desktopCaptureConstraints, installDisplayCaptureFallback } from "../stream.ts";

class FakeTrack {
    kind;

    constructor(kind) {
        this.kind = kind;
    }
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

function setup({ enabled = true, output = () => new FakeStream([new FakeTrack("video"), new FakeTrack("audio")]) } = {}) {
    const calls = { display: [], user: [] };
    const media = {
        getDisplayMedia: async constraints => {
            calls.display.push(constraints);
            throw notSupported();
        },
        getUserMedia: async constraints => {
            calls.user.push(constraints);
            return output();
        },
    };
    const warnings = [];
    const restore = installDisplayCaptureFallback({ media, enabled: () => enabled, logger: { warn: message => warnings.push(message) } });
    return { media, calls, warnings, restore };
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
