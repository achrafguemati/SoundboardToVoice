/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { installCodecCompatibility, preferEncodableVideoCodecs, videoCodecNames } from "../webrtcCodecCompat.ts";

const SENDER = { codecs: [{ mimeType: "video/VP8" }, { mimeType: "video/VP9; profile-id=0" }, { mimeType: "video/rtx" }, { mimeType: "audio/opus" }] };
const RECEIVER = { codecs: [{ mimeType: "video/H264; profile-level-id=42e01f" }, { mimeType: "video/VP8" }] };

function parsedCodecs() {
    return [
        { type: "audio", name: "opus", priority: 1, payloadType: 111, rtxPayloadType: null },
        { type: "video", name: "H264", priority: 1, payloadType: 102, rtxPayloadType: 103 },
        { type: "video", name: "VP8", priority: 2, payloadType: 96, rtxPayloadType: 97 },
    ];
}

class FakeConnection {
    codecs = parsedCodecs();
    emitted = [];
    setCodecsCalls = [];

    parseLocalDescription() {
        return { sdp: "offer", codecs: parsedCodecs() };
    }

    emit(event, ...args) {
        this.emitted.push([event, ...args]);
        return true;
    }

    setCodecs(audioCodec, videoCodec, context) {
        this.setCodecsCalls.push([audioCodec, videoCodec, context]);
    }
}

test("videoCodecNames keeps video codec names and strips parameters", () => {
    const names = videoCodecNames({ codecs: [{ mimeType: "video/H264; profile-level-id=42e01f" }, { mimeType: "video/VP8" }, { mimeType: "audio/opus" }] });
    assert.deepEqual([...names].sort(), ["H264", "VP8"]);
});

test("preferEncodableVideoCodecs puts an encodable codec first with explicit flags", () => {
    const encodable = videoCodecNames(SENDER);
    const decodable = videoCodecNames(RECEIVER);
    const fixed = preferEncodableVideoCodecs(parsedCodecs(), encodable, decodable);

    assert.deepEqual(fixed.map(codec => ({ type: codec.type, name: codec.name, priority: codec.priority, payloadType: codec.payloadType, rtxPayloadType: codec.rtxPayloadType, encode: codec.encode, decode: codec.decode })), [
        { type: "audio", name: "opus", priority: 1, payloadType: 111, rtxPayloadType: null, encode: undefined, decode: undefined },
        { type: "video", name: "VP8", priority: 1, payloadType: 96, rtxPayloadType: 97, encode: true, decode: true },
        { type: "video", name: "H264", priority: 2, payloadType: 102, rtxPayloadType: 103, encode: false, decode: true },
    ]);
});

test("preferEncodableVideoCodecs leaves codecs alone when capabilities are unknown", () => {
    const codecs = parsedCodecs();
    assert.equal(preferEncodableVideoCodecs(codecs, new Set()), codecs);
});

test("installCodecCompatibility fixes existing and future browser connections and restores cleanly", () => {
    const existing = new FakeConnection();
    const future = new FakeConnection();
    let futureConnection = null;
    const originalConnect = () => {
        futureConnection = new FakeConnection();
        return futureConnection;
    };
    const engine = {
        connect: originalConnect,
        eachConnection(callback) { callback(existing); },
    };
    const logs = [];
    const remove = installCodecCompatibility({
        engine,
        enabled: () => true,
        logger: { info: message => logs.push(message) },
        getSenderCapabilities: () => SENDER,
        getReceiverCapabilities: () => RECEIVER,
    });

    assert.deepEqual(existing.parseLocalDescription().codecs.filter(codec => codec.type === "video").map(codec => [codec.name, codec.priority, codec.encode]), [["VP8", 1, true], ["H264", 2, false]]);
    existing.emit("Connected", "webrtc", { sdp: "filtered", codecs: parsedCodecs() });
    const emitted = existing.emitted.at(-1);
    assert.deepEqual(emitted[2].codecs.filter(codec => codec.type === "video").map(codec => [codec.name, codec.priority, codec.encode]), [["VP8", 1, true], ["H264", 2, false]]);

    existing.setCodecs("opus", "H264", "default");
    assert.deepEqual(existing.setCodecsCalls.at(-1), ["opus", "VP8", "default"]);

    engine.connect();
    futureConnection.emit("Connected", "webrtc", { sdp: "filtered", codecs: parsedCodecs() });
    assert.equal(futureConnection.emitted.at(-1)[2].codecs.find(codec => codec.type === "video").name, "VP8");

    remove();
    assert.equal(engine.connect, originalConnect);
    assert.equal(existing.parseLocalDescription().codecs.find(codec => codec.type === "video").name, "H264");
    assert.ok(logs.some(message => message.includes("H264")));
});
