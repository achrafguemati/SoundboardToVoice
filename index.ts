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
import { createSoundCache, toGain } from "./sounds";
import { installDisplayCaptureFallback, installMediaEnginePatch, MediaEngineStoreLike } from "./stream";

interface SoundboardSound {
    soundId: string;
    guildId?: string;
    volume?: number;
}

const logger = new Logger("SoundboardToVoice");

function getMediaEngineStore(): MediaEngineStoreLike | undefined {
    try {
        return findByProps("getMediaEngine") as MediaEngineStoreLike | undefined;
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
const MAX_DECODED_SOUNDS = 16;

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

            const result = mixer.play(buffer, toGain(sound.volume, settings.store.volume));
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
            if (settings.store.hearSounds) FluxDispatcher.dispatch({ type: "GUILD_SOUNDBOARD_SOUND_PLAY_LOCALLY", sound, channelId });
        } catch (error) {
            logger.error("Failed to play a soundboard sound through the microphone", error);
            showToast({ text: "Couldn't play this sound. Check your voice connection and try again.", variant: "critical" });
        }
    },

    start() {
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
        }
    },

    stop() {
        removeDesktopSourceAcquire?.();
        removeDesktopSourceAcquire = undefined;
        removeDisplayCaptureFallback?.();
        removeDisplayCaptureFallback = undefined;
        mixer.stopAll();
        sounds.clear();
        decodedSounds.clear();
        decodedContext = undefined;
    },
});

