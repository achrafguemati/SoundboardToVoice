/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Fetching and caching of soundboard sound files.
// Kept free of Vencord/Discord imports so it can run under plain node in tests.

export interface SoundCacheOptions {
    fetchBytes(soundId: string): Promise<ArrayBuffer>;
    maxEntries?: number;
}

export function createSoundCache({ fetchBytes, maxEntries = 48 }: SoundCacheOptions) {
    // Insertion order doubles as recency: the first key is the least recently used
    const entries = new Map<string, Promise<ArrayBuffer>>();

    return {
        /** Resolves to a fresh copy of the encoded sound, because decodeAudioData detaches its input. */
        async get(soundId: string): Promise<ArrayBuffer> {
            let entry = entries.get(soundId);
            if (entry != null) {
                entries.delete(soundId);
                entries.set(soundId, entry);
            } else {
                const pending = fetchBytes(soundId);
                entry = pending;
                entries.set(soundId, pending);
                pending.catch(() => {
                    if (entries.get(soundId) === pending) entries.delete(soundId);
                });
                while (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
            }
            return (await entry).slice(0);
        },

        clear(): void {
            entries.clear();
        },
    };
}

export const DEFAULT_VOLUME_PERCENT = 40;
export const MAX_VOLUME_PERCENT = 100;

export function clampVolumePercent(volumePercent: number | null | undefined): number {
    if (!Number.isFinite(volumePercent)) return DEFAULT_VOLUME_PERCENT;
    return Math.max(0, Math.min(MAX_VOLUME_PERCENT, volumePercent!));
}

/** Combines a sound's own volume (0..1) with the plugin's volume setting in percent (0..100). */
export function toGain(soundVolume: number | null | undefined, volumePercent: number): number {
    const base = Math.max(0, Math.min(1, soundVolume ?? 1));
    return base * clampVolumePercent(volumePercent) / 100;
}

/**
 * Discord's soundboard volume store is not linear: its right-click slider is linear in
 * percent, while the stored value follows (percent / 100)^2.8 for values up to 100%.
 */
export function toNativeVolume(volumePercent: number): number {
    return Math.pow(clampVolumePercent(volumePercent) / 100, 2.8) * 100;
}
