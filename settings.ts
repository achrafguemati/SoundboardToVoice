/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

import { DEFAULT_VOLUME_PERCENT } from "./sounds";

export const settings = definePluginSettings({
    volume: {
        type: OptionType.SLIDER,
        description: "How loud soundboard sounds play, for you and other people in the call, in percent. Right-click the soundboard button in a call to change it quickly",
        markers: [0, 20, 40, 60, 80, 100],
        default: DEFAULT_VOLUME_PERCENT,
        stickToMarkers: false,
    },
    hearSounds: {
        type: OptionType.BOOLEAN,
        description: "Play the sound to yourself too (turn off for a more discreet setup)",
        default: true,
    },
    playWhileMuted: {
        type: OptionType.BOOLEAN,
        description: "Send sounds while you are muted; your real microphone stays silent",
        default: true,
    },
    unlockAllSounds: {
        type: OptionType.BOOLEAN,
        description: "Show sounds from all your servers in every channel, which normally needs Nitro",
        default: true,
        restartNeeded: true,
    },
    forceWebRTC: {
        type: OptionType.BOOLEAN,
        description: "Required on Discord Desktop: run voice on the WebRTC engine so the sound can be mixed into the microphone. Restart after changing",
        default: true,
        restartNeeded: true,
    },
    fixStreamAudio: {
        type: OptionType.BOOLEAN,
        // Was "fixStreamAudio": the setting predates the video half of the fix, but renaming it
        // would drop the user's choice, so the key stays.
        description: "On Discord Desktop, restore screen sharing under Force WebRTC: video and system audio. Shares your main screen; Discord's window picker cannot be used on that engine",
        default: true,
    },
});
