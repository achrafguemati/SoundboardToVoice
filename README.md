# SoundboardToVoice

A Vencord userplugin that plays Discord soundboard sounds **through your microphone**, so everyone in the call hears them.

It works without Nitro and without the *Use Soundboard* / *Use External Sounds* permissions, in servers, DMs, and group calls.

> [!WARNING]
> Client mods are against Discord's Terms of Service. This plugin deliberately gets around a paid feature and server permissions. Use it at your own risk and respect the rules of every server you are in.

## Download

[![Download install.bat](https://img.shields.io/badge/Download-install.bat-2ea44f?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/achrafguemati/SoundboardToVoice/releases/download/installer/install.bat)

Click the button to download `install.bat`. You do not need to download a ZIP or extract anything.

## How to run (Windows)

1. Click **Download install.bat** above.
2. Double-click the downloaded file. If Windows SmartScreen appears, choose **More info â†’ Run anyway**.
3. Confirm when it asks to close Discord. It downloads the plugin and Vencord if needed, builds, injects, and restarts Discord.
4. Enable **SoundboardToVoice** in **Settings â†’ Vencord â†’ Plugins**, keep **Force WebRTC** on, and restart Discord if the plugin asks.

Requirements: Windows, Git, Node.js 18+, Discord Desktop or Vesktop. pnpm is enabled automatically through corepack.

Advanced: add `-NoInject` to skip injection, or `-VencordDir <path>` to use an existing Vencord checkout.

## What this version changes

- Updated for Discord stable build **690964** and Vencord **1.15.22**.
- Removed the `SOUNDBOARD_TRACK_USAGE` dispatch, so playing a sound no longer records it in Discord's synced "frequently used" data.
- Added a decoded-audio cache, so replaying a sound starts instantly instead of decoding it again.
- The soundboard picker no longer shows padlocks or the "join sounds with Nitro" banner for sounds the plugin unlocks.
- Cleaner errors, safer audio-source cleanup, and conflict detection for `SoundboardPermissionsBypass` / `SoundboardUnlocker`.
- Screen sharing works again under **Force WebRTC**: Electron never hands Discord a display stream, so streams used to fail with error **1001**. The WebRTC engine also starts a stream with an empty capture pool, which is the black-video case with no error at all. The plugin now captures the desktop itself and feeds it to the engine before go-live, sharing the main screen with system audio.
- All patches validated against the live Discord bundle, with 62 passing unit tests.

## How it works, in short

Discord's official soundboard does not send audio. The client asks Discord's server to play a sound; the server checks Nitro and permissions, then every client plays the file locally. Without Nitro, that request is rejected and only your own local preview plays.

This plugin never makes that request. It:

1. Switches Discord Desktop to its WebRTC voice engine, where the microphone is a normal Web Audio stream.
2. Mixes the sound file into the outgoing microphone stream.
3. Keeps the speaking flag and mute/PTT behavior correct while the sound plays.
4. Optionally dispatches Discord's local playback event so you hear it too.

On Vesktop and the browser, the WebRTC engine is already used, so no engine switch is needed.

## Detection and safety

No client modification can guarantee it will never be detected. Vencord itself is detectable in general, and Discord can change its client at any time.

This plugin keeps the plugin-specific footprint as small as possible:

- It never calls `SEND_SOUNDBOARD_SOUND` or `SEND_SOUNDBOARD_ECHO`.
- It never sends chat messages, slash commands, or voice-state updates.
- It does not dispatch usage tracking, so no sound is added to Discord's synced frecency data.
- The only network request is downloading the sound file from Discord's normal CDN.
- What other users receive is ordinary outgoing microphone audio.

The remaining trade-off is the WebRTC engine switch on Discord Desktop. It may look different from the native engine to Discord, and it changes local voice features (see Limitations).

## Requirements

- Vencord **built from source** (userplugins cannot be added to the prebuilt installer version).
- Git, Node.js, and pnpm (you already have them if you built Vencord).
- Discord Desktop, Vesktop, or a Chromium browser.

## Install

### Manual install

```bash
cd Vencord/src/userplugins
git clone https://github.com/achrafguemati/SoundboardToVoice soundboardToVoice
cd ../..
pnpm install
pnpm build
```

Close Discord completely, inject if needed (`pnpm inject`), start Discord, then enable **SoundboardToVoice** in **Settings â†’ Vencord â†’ Plugins**.

On Discord Desktop, keep **Force WebRTC** enabled and restart Discord when the plugin asks. Then join a voice channel and click any sound.

If you use the [vencord-plugin-pack](https://github.com/achrafguemati/vencord-plugin-pack), the sync script installs this plugin automatically.

## Settings

| Setting | Default | What it does |
|---|---|---|
| Volume | 40% | How loud soundboard sounds play, for you and other people in the call (0–100%). Also available by right-clicking the soundboard button in a call. |
| Hear sounds | on | Also plays the sound locally, at the same volume as the one other people hear. Turn off for a more discreet setup. |
| Send while muted | on | Sends sounds while you are self-muted; your real microphone stays silent. |
| Unlock all sounds | on | Shows sounds from every server in every channel, and hides the Nitro locks and upsell banner in the picker. Needs a restart. |
| Force WebRTC | on | Discord Desktop only. Required so the plugin can mix into the microphone. Needs a restart. |
| Fix screen sharing | on | Restores screen sharing under Force WebRTC, including the capture Discord forgets to prepare. Shares the selected window or screen as video only (system audio is not captured so other participants are not echoed); if Windows cannot capture that window, it shares the primary screen instead. |

## Troubleshooting

**Others cannot hear the sound**

1. Make sure **Force WebRTC** is on and restart Discord.
2. Leave and rejoin the voice channel, then try again.
3. Check that you are not server-muted (a server mute overrides the plugin).
4. Run the patch checker below after a Discord update.

**Stuck on "Authenticating" or video/screen share is marked unsupported**

A Discord update changed the engine code. Run:

```bash
cd Vencord/src/userplugins/soundboardToVoice
node tools/check-patches.mjs
```

The checker downloads the current web bundle, applies every patch, and reports which one broke.

**Screen share is black, silent, or Discord shows error 1001 (stream-soundshare-failed)**

Discord's WebRTC engine asks Electron for a display stream, and Electron refuses; it also expects the capture to be prepared before go-live and otherwise starts the stream with no video track. Keep **Fix screen sharing** on and restart Discord: the plugin captures the selected window or screen as video only and hands it to the engine. Changing the shared screen or window starts a new capture instead of keeping the previous one. If Windows refuses to capture a specific window, the plugin falls back to the primary screen so the stream still has video. If you need Discord's native picker, turn **Force WebRTC** off, at the cost of the soundboard.

**Noise suppression, Krisp, clips, or screen-share audio changed**

Those features belong to Discord's native voice engine. Disable **Force WebRTC** (or the plugin) and restart to go back. The plugin cannot send sounds on the native engine.

**The soundboard panel is missing**

Enable **Unlock all sounds**, restart Discord, and open the soundboard from a voice channel where you have *Speak* permission.

## Limitations

- The WebRTC engine is not the native engine. Krisp may not be available, and clips and the overlay have not been verified with the switch.
- With **Force WebRTC**, screen sharing uses the fallback desktop capture. It shares a window or screen as video only: system audio is not captured because the desktop loopback also records other participants' voices and would echo them back. If Windows cannot capture the selected window it shares the primary screen instead.
- A server mute or a stage "audience" role still silences you, sounds included.
- Discord updates can break minified-code patches; use the checker and update the regexes.
- Sounds are sent as your voice, so normal server rules about microphones and soundboards still apply.

## Development

```bash
node --test "tests/*.test.mjs"   # unit tests: mixer, sound cache, patches
node tools/check-patches.mjs     # validate patches against the live bundle
```

| File | Purpose |
|---|---|
| `index.ts` | Plugin definition, wiring, `playSound`, decoded cache |
| `patches.ts` | All webpack patches, grouped by purpose |
| `mixer.ts` | Mixes sounds into the mic; speaking, mute, and PTT rules |
| `sounds.ts` | Fetches and caches encoded sound files |
| `settings.ts` | Plugin settings |
| `tools/` | Patch checker |
| `tests/` | Unit tests |

## License

GPL-3.0-or-later, the same license as Vencord. See [LICENSE](LICENSE).
