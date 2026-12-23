/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { showNotification } from "@api/Notifications";
import { isPluginEnabled } from "@api/PluginManager";
import { Logger } from "@utils/Logger";
import definePlugin from "@utils/types";
import { findByProps } from "@webpack";
import { FluxDispatcher, showToast } from "@webpack/common";

import { AudioInputLike, createMixer } from "./mixer";
import { audioPatches, enginePatches, nitroPatches, soundboardPatches, uiPatches } from "./patches";
import { settings } from "./settings";
import { createSoundCache, clampVolumePercent, toGain, toNativeVolume } from "./sounds";
import { installDisplayCaptureFallback, installMediaEnginePatch, MediaEngineStoreLike } from "./stream";
import { CodecEngineStoreLike, installCodecCompatibilityForStore } from "./webrtcCodecCompat";

interface SoundboardSound {
    soundId: string;
    guildId?: string;
    volume?: number;
}

const logger = new Logger("SoundboardToVoice");

function getMediaEngineStore(): (MediaEngineStoreLike & CodecEngineStoreLike) | undefined {
    try {
        return findByProps("getMediaEngine") as (MediaEngineStoreLike & CodecEngineStoreLike) | undefined;
    } catch {
        return undefined;
    }
}

const mixer = createMixer({
    playWhileMuted: () => settings.store.playWhileMuted,
});

const sounds = createSoundCache({
    async fetchBytes(soundId) {
        const cdnHost = window.GLOBAL_ENV?.CDN_HOST ?? "cdn.discordapp.com";
        const response = await fetch(`https://${cdnHost}/soundboard-sounds/${encodeURIComponent(soundId)}`);
        if (!response.ok) throw new Error(`Soundboard sound request failed with status ${response.status}`);
        return response.arrayBuffer();
    },
});

const decodedSounds = new Map<string, AudioBuffer>();
let decodedContext: AudioContext | undefined;
let removeDisplayCaptureFallback: (() => void) | undefined;
let removeDesktopSourceAcquire: (() => void) | undefined;
let removeCodecCompatibility: (() => void) | undefined;
let syncedNativeVolume: number | undefined;
const MAX_DECODED_SOUNDS = 16;

/**
 * Keeps Discord's own soundboard volume in step with the plugin's volume. Discord uses it for
 * local playback, and the right-click menu slider reads it back, so both the player and the
 * people in the call get the same loudness.
 */
function syncNativeVolume(percent: number): void {
    if (syncedNativeVolume === percent) return;
    syncedNativeVolume = percent;
    FluxDispatcher.dispatch({
        type: "USER_SOUNDBOARD_SET_VOLUME",
        volume: toNativeVolume(percent),
        location: [],
    });
}

async function decodeSound(context: AudioContext, soundId: string): Promise<AudioBuffer> {
    if (decodedContext !== context) {
        decodedContext = context;
        decodedSounds.clear();
    }

    const cached = decodedSounds.get(soundId);
    if (cached != null) {
        decodedSounds.delete(soundId);
        decodedSounds.set(soundId, cached);
        return cached;
    }

    const buffer = await context.decodeAudioData(await sounds.get(soundId));
    decodedSounds.set(soundId, buffer);
    while (decodedSounds.size > MAX_DECODED_SOUNDS) decodedSounds.delete(decodedSounds.keys().next().value!);
    return buffer;
}

export default definePlugin({
    name: "SoundboardToVoice",
    description: "Plays Discord soundboard sounds through your microphone, so they work without Nitro or the Use Soundboard permission.",
    authors: [{ name: "achrafguemati", id: 1566179859367989291n }],
    tags: ["Fun", "Voice"],
    settings,

    patches: [
        ...enginePatches.map(patch => ({ ...patch, predicate: () => IS_DISCORD_DESKTOP && settings.store.forceWebRTC })),
        ...audioPatches,
        ...soundboardPatches,
        ...uiPatches.map(patch => ({ ...patch, predicate: () => settings.store.unlockAllSounds })),
        ...nitroPatches.map(patch => ({ ...patch, predicate: () => settings.store.unlockAllSounds })),
    ],

    mixInput(input: AudioInputLike, stream: MediaStream): MediaStream {
        try {
            return mixer.attach(input, stream);
        } catch (error) {
            // Never break the microphone over this: fall back to Discord's own stream
            logger.error("Failed to set up the microphone mixer", error);
            return stream;
        }
    },

    releaseInput(stream: MediaStream): void {
        mixer.release(stream);
    },

    shouldEnableInput(input: AudioInputLike): boolean {
        return mixer.shouldEnableTrack(input);
    },

    resolveSpeaking(input: AudioInputLike, speaking: boolean): boolean {
        return mixer.resolveSpeaking(input, speaking);
    },

    // Called by the right-click menu on the soundboard button (Discord's own volume slider)
    getMenuVolume(): number {
        return clampVolumePercent(settings.store.volume);
    },

    setMenuVolume(percent: number): void {
        const clamped = clampVolumePercent(percent);
        // The same menu handler also dispatches USER_SOUNDBOARD_SET_VOLUME, so this is in sync
        syncedNativeVolume = clamped;
        settings.store.volume = clamped;
    },

    async playSound(sound: SoundboardSound, channelId: string): Promise<void> {
        const context = mixer.getContext();
        if (context == null) {
            showToast({
                text: IS_DISCORD_DESKTOP && !settings.store.forceWebRTC
                    ? "Enable Force WebRTC in SoundboardToVoice settings, then restart Discord."
                    : "Join a voice channel first, then click the sound again.",
                variant: "critical",
            });
            return;
        }

        try {
            await context.resume();
            const buffer = await decodeSound(context, sound.soundId);

            const volumePercent = clampVolumePercent(settings.store.volume);
            const gain = toGain(sound.volume, volumePercent);
            const result = mixer.play(buffer, gain);
            if (result !== "started") {
                showToast({
                    text: result === "muted"
                        ? "You are muted. Unmute, or enable \"Send sounds while muted\" in SoundboardToVoice settings."
                        : "Join a voice channel first, then click the sound again.",
                    variant: "critical",
                });
                return;
            }

            // Discord's own local playback, exactly as if the sound had been sent the official way.
            // No usage event is dispatched: that would sync the sound to Discord's servers.
            // Local playback already applies Discord's soundboard volume, which we keep equal to
            // the plugin volume, so the user and the people in the call hear the same level.
            if (settings.store.hearSounds) {
                syncNativeVolume(volumePercent);
                FluxDispatcher.dispatch({
                    type: "GUILD_SOUNDBOARD_SOUND_PLAY_LOCALLY",
                    sound,
                    channelId,
                });
            }
        } catch (error) {
            logger.error("Failed to play a soundboard sound through the microphone", error);
            showToast({ text: "Couldn't play this sound. Check your voice connection and try again.", variant: "critical" });
        }
    },

    start() {
        const storedVolume = settings.store.volume;
        const clampedVolume = clampVolumePercent(storedVolume);
        if (storedVolume !== clampedVolume) settings.store.volume = clampedVolume;

        // These patch the same Discord code, and whichever plugin patches first wins
        const conflicts = ["SoundboardPermissionsBypass", "SoundboardUnlocker"].filter(isPluginEnabled);
        if (conflicts.length > 0) {
            showNotification({
                title: "SoundboardToVoice",
                body: `Disable ${conflicts.join(" and ")} and restart Discord. The plugins conflict.`,
                permanent: true,
                noPersist: true,
            });
        }

        // Discord's WebRTC engine asks for desktop audio through getDisplayMedia, which Electron
        // cannot provide; without this the stream dies with error 1001 (stream-soundshare-failed).
        // It also expects the screen source to be acquired before go-live; without that the
        // stream starts black with no video track and no error at all.
        if (IS_DISCORD_DESKTOP) {
            removeDisplayCaptureFallback = installDisplayCaptureFallback({
                media: navigator.mediaDevices,
                enabled: () => settings.store.fixStreamAudio,
                logger,
            });
            removeDesktopSourceAcquire = installMediaEnginePatch({
                store: getMediaEngineStore(),
                enabled: () => settings.store.fixStreamAudio,
                logger,
            });
            // The browser engine can only encode VP8, but Discord otherwise advertises and
            // selects H264, which leaves remote viewers on a black screen. Keep codec
            // negotiation scoped to the WebRTC engine so the native engine is untouched.
            removeCodecCompatibility = installCodecCompatibilityForStore({
                store: getMediaEngineStore(),
                enabled: () => settings.store.forceWebRTC,
                logger,
            });
        }
    },

    stop() {
        removeCodecCompatibility?.();
        removeCodecCompatibility = undefined;
        removeDesktopSourceAcquire?.();
        removeDesktopSourceAcquire = undefined;
        removeDisplayCaptureFallback?.();
        removeDisplayCaptureFallback = undefined;
        mixer.stopAll();
        syncedNativeVolume = undefined;
        sounds.clear();
        decodedSounds.clear();
        decodedContext = undefined;
    },
});

