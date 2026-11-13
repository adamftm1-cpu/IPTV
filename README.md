# IPTV

A Windows-first IPTV desktop app built with Electron, React, and TypeScript. Its custom teal-and-lime IPTV logo is used in the app and on the Windows executable. It includes Xtream login, provider catalog browsing, an in-app video player, and channel program-guide information when the provider supplies it.

Brand assets are in `assets/iptv-logo.svg`, `assets/iptv-icon.svg`, and `assets/iptv.ico`.

The Xtream login verifies credentials with the provider's `player_api.php` endpoint and saves successful credentials encrypted with Windows secure storage. At login and when Refresh all is selected, the app loads every live channel, movie, and series. Category navigation filters that cached catalog locally; refresh retains the current category. Movies and series open on the Recently Added category by default, with the category also available as a filter. Discover shows up to the five most recently added movies and series in separate shelves, followed by Continue watching for movies and episodes with saved progress. Playback progress is saved locally and offers Resume or Watch from start; live TV and catch-up are excluded. Progress entries can be removed from the shelf. The Recently Added category is limited to items added in the last 90 days. Search is a dedicated page below My list and searches the full loaded catalog, grouping matches into Live TV, Series, Movies, and Catch-up; catch-up results include archive-capable channels and open their archive guide. Provider-supplied channel and title artwork is shown without cropping when available. Bookmark controls add or remove provider items from My list; favourites are stored locally on the device. Series with multiple seasons offer a season selector before listing episodes; provider-supplied series descriptions, episode summaries, and episode artwork are shown when available. Movie descriptions are shown in the player when supplied by the provider. The What's on page lists live channels in the selected category with current and next two programme listings, loading EPG data with up to four concurrent provider requests. Live TV channels are identified as LIVE even when they also support catch-up; CATCH-UP is shown only in the catch-up listings. On large displays the main app uses a wider, centered content area and no more than five catalog tiles per row, without globally zooming the interface or introducing horizontal scrolling; ordinary windows retain their existing responsive layout and the separate player window keeps its own sizing. The startup overlay reports each content load and the initial EPG request.

Live and VOD playback supports HLS, MPEG-TS, MP4, and WebM; MKV-family files are transcoded at real-time input speed with the bundled FFmpeg to prevent paused playback from accumulating excessive buffered data. Transcode diagnostics include FFmpeg version and exit details, bounded packet-timestamp traces on failure, and request/response cancellation events; stream URLs and custom header values are redacted. HLS playback retries transient manifest, playlist, and segment loads; fatal network errors offer a fresh stream retry, while codec/media errors can retry once with AAC audio transcoding. Stream availability still depends on the provider and your internet connection. The player uses a single integrated control bar for play/pause, seeking, volume, mute, audio/subtitle track selection, and fullscreen. Alternate HLS audio and subtitle renditions are switched by hls.js. For movies and episodes with supported embedded audio or text-subtitle streams, FFmpeg detects the source video/audio codecs, video resolution, audio channel layout, and tracks; these details appear beside the title in the player. Changing audio reopens playback at the current position, and embedded text subtitles are extracted in two-minute windows around the current position and rendered over the video in both the main and pop-out players, with timestamps retained and windows refreshed during playback and seeks. Bitmap subtitles and formats that cannot be converted are not offered. Track availability depends on the provider stream. Codec details describe the source stream and may not be available for HLS streams; provider metadata such as episode duration does not confirm that a stream URL is reachable or playable. Controls hide after three seconds of playback inactivity and reappear on pointer movement or keyboard interaction; in fullscreen, the pointer hides along with the controls. Movies, episodes, and catch-up programmes show a duration-aware seek timeline; native seek is used when supported, with offset playback for transcoded/archive streams. The pop-out is a resizable, video-only window with the same controls; use its return button to move playback back into the app. Closing the pop-out window ends playback and returns to the library, saving the movie/episode position. Resume offsets are retained for transcoded video, and movie/episode progress is saved while watching, on pause, when closing the player, and when closing the app. Clicking outside the player does not stop or close playback; use the close button to end the stream. Live Now/Next information uses `get_short_epg`. Catch-up has no category filter: it lists all archive-capable channels, loads `get_simple_data_table`, lets you choose a past date and programme, then requests that programme through the Xtream timeshift URL using the provider's timezone when available. Actual local recording is not implemented. Use an HTTPS server URL when your provider supports it.

The former Recordings section has been removed.

The bundled FFmpeg executable is GPL-3.0-or-later. Before redistributing the packaged app, comply with that license and the notices in the FFmpeg package, or replace it with an appropriately licensed FFmpeg build.

## Requirements

- Node.js 20 or newer
- npm

On Windows, open this folder in a terminal after installing Node.js.

## Run locally

```powershell
npm ci
npm run dev
```

If dependencies become damaged, run `npm ci` again to replace `node_modules` from the lockfile.

## Build

```powershell
npm run build
```

This runs TypeScript checks and creates production bundles in `out/`.

## Create a Windows desktop executable

```powershell
npm run dist:win
```

When packaging finishes, the portable app is `release/IPTV-1.5.exe`. Copy that file to your Desktop and double-click it to launch IPTV. It does not install the app or create a shortcut; app data is stored in your Windows user profile. Existing Signal Desktop credentials and local settings continue to use their original data folder. Windows may show a SmartScreen warning because the executable is not code-signed.