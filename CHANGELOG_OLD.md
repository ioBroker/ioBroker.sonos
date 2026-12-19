# Older changes
## 4.6.0 (2026-11-09)
* (@GermanBluefox) Added the web components `<iob-sonos-player>` and `<iob-sonos-rooms>` (`common.webComponents`): the SONOS player and SONOS rooms widgets for Aura and every other host of `@iobroker/web-components`
* (@GermanBluefox) Added a SONOS control centre for Aura and other dashboards: all speakers with player, group and library in one place
* (@GermanBluefox) Fixed wrong translations of the vis-2 widgets and the web components, e.g. "Show rooms" read as "showroom" in Italian, Spanish, Ukrainian and Chinese

## 4.5.1 (2026-11-04)
* (@GermanBluefox) Fixed "Cannot process transport-state: Parameter "timeout" needs to be of type "number"": settings saved by the old admin page hold the update interval of the elapsed time as a string, which js-controller rejects. The error aborted every update of the playback, so title, artist and cover stayed at the first track after a restart

## 4.5.0 (2026-11-04)
* (@GermanBluefox) Stereo pairs are marked: `pair_role` (`left`/`right`) and `pair_partner` tell which speakers belong together, and the description of the channel says which of the two SONOS controls the pair through. The hidden speaker of a pair never got values and ignored commands without telling why - a command written to it now names the channel to use instead
* (@GermanBluefox) A speaker that replaces another one at the same IP address takes over its channel once the old speaker is no longer part of the SONOS system. Since 4.4.0 the new speaker got no channel and the old channel stayed empty without a word in the log (#140)

## 4.4.0 (2026-11-04)
* (@GermanBluefox) A speaker that gets a new IP address keeps its channel and states: the channel is bound to the serial id of the speaker the first time it is found, and another speaker that gets the old address does not take it over (#140)
* (@GermanBluefox) Errors of the `sonos-discovery` backend appear in the ioBroker log: the library wrote them to the console, so an event it could not process - which then never reached the states - left no trace (#177)
* (@GermanBluefox) TTS (sayIt): a file the speaker cannot play, no longer leaves the volume at 0 and blocks every further announcement until a restart - the state before TTS is restored and the next announcement is played (#176)
* (@GermanBluefox) A track without a cover of its own shows the cover of what was started - the station logo or the art Alexa sends along with Amazon Music and Sonos Radio. Only real images are cached as cover: an audio file or a stream answered for the cover URL shows the default cover instead of a broken one, and an aborted download no longer stays in the cache (#64)
* (@GermanBluefox) A speaker that leaves a group no longer keeps the playback of the group (`state_simple` stayed `true`, the title of the group was shown): after the topology change its own state is read again (#121)
* (@GermanBluefox) vis-2 player: the tabs of the source selection always fit into the widget - without room for the labels they show the icons only - and the mute button moved into the volume row instead of wrapping into a line of its own

## 4.3.0 (2026-11-02)
- (copilot) Adapter requires node.js >= 22.19.0 now
* (@GermanBluefox) The event port of the new backend (`@svrooij/sonos`) is set in the instance settings instead of the environment variable `SONOS_LISTENER_PORT`
* (@GermanBluefox) Fixed the column widths of the settings on large screens and the German text for fade-in
* (@GermanBluefox) The objects of the speakers are created without the deprecated `createChannel`/`createState`, so js-controller no longer logs them as deprecated (#238)
* (@GermanBluefox) Fixed `current_elapsed_s`: a time like `1:02:03` jumped to second 3 instead of 1 h 2 min 3 s
* (@GermanBluefox) An adapter stopped while it was still starting no longer starts the SONOS library and its timers afterwards (warning "setInterval called, but adapter is shutting down")
* (@GermanBluefox) Added the alarms: every alarm of the SONOS app is under `alarms` and can be switched, changed and deleted, `alarms.create` creates new ones, and `alarm_next` of every speaker tells when its next alarm rings (#65, #325)
* (@GermanBluefox) Added the battery of Move and Roam: `battery_level` and `battery_charging` (#116, #211)
* (@GermanBluefox) Added `led` for the status LED - also of a Boost - `button_lock` and `sleep_timer` (#253, #66)
* (@GermanBluefox) Added `autoplay`: set it to `false` to only load a favorite or playlist with `favorites_set`/`playlist_set` without starting playback (#173)

## 4.2.16 (2026-10-26)
* (@GermanBluefox) `current_cover` changes with every new cover (`/sonos/coverImage/<ip>.png?v=<hash>`), so vis, Lovelace and the browser show the new cover instead of the old one - for example when switching back to a radio station (#204, #205)

## 4.2.15 (2026-10-26)
* (@GermanBluefox) `alive` turns false when a speaker is switched off or goes to sleep: every speaker is checked every 30 seconds (#252)
* (@GermanBluefox) Covers that were not used for 30 days are removed from the cache folder `iobroker-data/sonosCache`, which grew without limit (#222)

## 4.2.14 (2026-10-26)
* (@GermanBluefox) The Control tab and the ioBroker.devices widgets are built again with the current GUI components and React, as before 4.2.13

## 4.2.13 (2026-10-26)
* (@GermanBluefox) Fixed detection of radio streams (current_type, current_station, current_title) in the new backend (#363)
* (@GermanBluefox) The adapter no longer stops with "Cannot read properties of undefined (reading 'members')" when a speaker leaves or rejoins the network (#170, #192, #269, #272)
* (@GermanBluefox) Local TTS files are handed to the speaker under `/sonos/...` of the web adapter; the former `/files/sonos/...` URL does not exist there (#187)

## 4.2.12 (2026-10-17)
* (@GermanBluefox) Updated packages

## 4.2.11 (2026-10-14)
* (@GermanBluefox) Added the sizes for all screens to the settings. Removed the outdated admin pages
* (@GermanBluefox) The TCP port for the SONOS events is reported to js-controller 8 as a used resource

## 4.2.10 (2026-10-13)
* (@GermanBluefox) Small repo-checker fixes

## 4.2.9 (2026-09-15)
* (@GermanBluefox) SONOS player widget for ioBroker.devices: the tile looks like the media player of `ioBroker.devices`, and a click opens the full player with shuffle, repeat, seek, volume and the source selection

## 4.2.6 (2026-09-09)
* (@GermanBluefox) Corrected devices widget

## 4.2.5 (2026-09-08)
* (@GermanBluefox) Added a control page for the web adapter under `/sonos/`, plus a tile on the admin overview
* (@GermanBluefox) Added the source selection (favorites, playlists, queue, recently played, sources) to all four widgets
* (@GermanBluefox) Added `queue_array`, the play queue as JSON - `queue` joins the tracks with a comma and cannot be split back reliably

## 4.2.2 (2026-09-08)
* (@GermanBluefox) Added two widgets for the `ioBroker.devices` dashboard: SONOS player and SONOS rooms
* (@GermanBluefox) Added a "Control" tab to the instance settings, which plays and groups the speakers directly in admin

## 4.2.0 (2026-09-06)
* (@GermanBluefox) The client library can be switched in the instance settings
* (@GermanBluefox) Added `@svrooij/sonos` as an experimental alternative to `sonos-discovery`
* (@GermanBluefox) The adapter talks to a backend interface now, so both libraries fill the same states

## 4.1.0 (2026-09-06)
* (@GermanBluefox) Added a React implementation of `Sonos Control` for vis-2, plus the new `Sonos room` widget
* (kosmix1980) vis widget: rooms, groups, favorites, playlists, queue, recent tracks and sources
* (kosmix1980) Sources: TuneIn, music library, network shares, line-in and SMAPI catalog search
* (kosmix1980) TV HDMI as a playable source with format, cover, night sound and speech enhancement
* (kosmix1980) Added `playlist_list` / `playlist_list_array` and per-room `recent_tracks`
* (kosmix1980) Group members follow the coordinator's now-playing and transport
* (@GermanBluefox) TV is offered only on speakers that have an HDMI/optical input
* (@GermanBluefox) Music services are listed only when the household reports them
* (@GermanBluefox) Removed the YouTube Music catalog search: it used a private, undocumented Google endpoint
* (@GermanBluefox) Only the group coordinator updates the elapsed time of the group now
* (@GermanBluefox) SMAPI account tokens are stored with restrictive file permissions

## 4.0.3 (2026-08-13)
* (@GermanBluefox) Fixed TTS: without a volume in the file name, the announcement was played with volume 0
* (@GermanBluefox) Fixed the immediate stop of TTS: the state before TTS was not restored and TTS stayed blocked
* (@GermanBluefox) A muted player is unmuted now for the announcement and muted again afterwards
* (@GermanBluefox) An empty value in the `tts` state stops the running announcement
* (@GermanBluefox) The adapter was migrated to TypeScript and is now based on classes
* (@GermanBluefox) The "root" device object is created now by js-controller from io-package.json
* (biglouis) Missing states of the already existing devices will be created at the start
* (VierlingMt) Fixed the error if `favorites_set` was called with an empty value
* (seb2010) Added support for treble and bass information
* (Apollon77) stores the tts files in files instead of binary states

## 3.0.0 (2023-10-09)
* (udondan) Added support for the playing Sonos playlists (added new state `playlist_set`)
* (bluefox) The minimal node.js version is 16

## 2.3.3 (2023-09-21)
* (foxriver76) fixed cover url

## 2.3.2 (2023-09-20)
* (foxriver76) stores the cover file in files instead of binary states

## 2.3.1 (2023-03-22)
* (Apollon77) Prepare for future js-controller versions

## 2.3.0 (2023-01-11)
* (Standarduser & Jey-Cee) Added new states `favorites_list_html` and `queue_html with covers`
* (Standarduser) Changed default album art if no cover was found
* (bluefox) Configuration migrated to JSON-Config

## 2.2.3 (2022-07-04)
* (Rello) Added track number state

## 2.2.2 (2022-06-12)
* (Apollon77) Prevent js-controller warnings

## 2.2.1 (2022-06-12)
* (Apollon77) fix group volume state

## 2.2.0 (2022-06-08)
* (Apollon77) Remove logic that adjusted the group volume after one member volume was set
* (Apollon77) Make sure to not set state values for devices that are not configured
* (Apollon77) Try to catch network errors

## 2.1.7 (2021-12-20)
* (bluefox) Corrected error with "SONOS not found"

## 2.1.4 (2021-12-17)
* (bluefox) Catch possible errors by the start and unload

## 2.1.1 (2020-11-08)
* (Apollon77) Prevent crash case (Sentry IOBROKER-JS-CONTROLLER-S7, #78)

## 2.1.0 (2020-05-31)
* (bluefox) TTS Refactoring

## 2.0.2 (2020-05-25)
* (bluefox) Refactoring

## 2.0.1 (2019-11-04)
* (klein0r) create sonos cache directory

## 2.0.0 (2019-08-13)
* (bluefox) no web server any more
* (bluefox) update all used npm packages

## 1.8.0 (2019-01-04)
* (bluefox) Support js-controller compact mode

## 1.7.7 (2018-08-06)
* (bluefox) Fixed error with node.js 6

## 1.7.5 (2018-08-06)
* (bluefox) Trying to correct fade-out

## 1.7.4 (2018-07-23)
* (bluefox) The group volume has a valid role now
* (bluefox) Important changes: state cover.png renamed to "cover_png"
* (bluefox) added shuffle, repeat and crossfade modes. To enable it you must delete device from list and add it again
* (bluefox) better icon
* (bluefox) fix fade out option

## 1.7.1 (2018-07-17)
* (bluefox) Ready for npm6

## 1.7.0 (2018-07-16)
* (bluefox) Added the support of Admin3

## 1.6.2 (2017-08-16)
* (soef) no duration/elapsed update on radio

## 1.6.0 (2017-04-09)
* (justr1) Enhance group Handling

## 1.5.0 (2017-02-23)
* (bluefox) use new configuration dialog

## 1.4.4 (2017-01-29)
* (soef) removeFromGroup extended

## 1.4.3 (2017-01-08)
* (bluefox) Allow to use the sonos web via with proxy

## 1.4.2 (2016-12-29)
* (bluefox) add states for vis control and change some roles

## 1.3.1 (2016-12-27)
* (bluefox) Fix TTS if fade was 0

## 1.3.0 (2016-12-13)
* (bluefox) Fix api changes of SONOS module

## 1.2.1 (2016-12-10)
* (bluefox) add web adapter as dependency

## 1.2.0 (2016-10-25)
* (bluefox) tts was rewritten because of new sonos-discovery interface

## 1.1.0 (2016-10-20)
* (bluefox) update sonos npm packets
* (bluefox) configurable fadeIn and fadeOut

## 1.0.0 (2016-10-16)
* (bluefox) fix fade out

## 0.2.2 (2016-09-30)
* (bluefox) fix types of states

## 0.2.1 (2016-09-25)
* (soef) fixed restore of radio after sayIt

## 0.2.0 (2016-07-28)
* (soef) fixed restore of radio after sayIt
* (bluefox) fix log outputs
* (bluefox) update libraries and use fix versions of it

## 0.1.10 (2016-05-26)
* (bluefox) check type of "state"

## 0.1.9 (2016-05-20)
* (bluefox) change default port to 8080

## 0.1.8 (2016-02-22)
* (hagen) - Better handling of radio stations (show -> album, streamInfo -> artist)
* (hagen) New state 'current_type' to tell if a track or radio is playing
* (hagen) (Hopefully) fixed the unreliable cover art update

## 0.1.7 (2015-09-14)
* (bluefox) fix favorites set

## 0.1.6 (2015-02-25)
* (bluefox) implement tts if radio is playing

## 0.1.5 (2015-02-13)
* (bluefox) set volume by TTS

## 0.1.4 (2015-01-04)
* (bluefox) catch errors if states deleted

## 0.1.3 (2015-01-02)
* (bluefox) enable npm install

## 0.1.2 (2014-12-12)
* (bluefox) redirect logging messages to ioBroker

## 0.1.1 (2014-12-04)
* (bluefox) translate grid in config dialog

## 0.1.0 (2014-12-04)
* (bluefox) use sonos-web-controller module as tarball from git

## 0.0.5 (2014-11-24)
* (bluefox) support of new naming concept

## 0.0.4 (2014-11-22)
* (bluefox) support of text to speech

## 0.0.3 (2014-11-01)
* (bluefox) support of text to speech and cover image

## 0.0.2 (2014-11-01)
* (bluefox) improve configuration edit
