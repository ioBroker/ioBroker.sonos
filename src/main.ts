/**
 *      ioBroker Sonos Adapter
 *      Copyright (c) 12'2013-2026 Bluefox <dogafox@gmail.com>
 *      MIT License
 *
 *      derived from https://github.com/jishi/node-sonos-web-controller by Jimmy Shimizu
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as os from 'node:os';

import * as utils from '@iobroker/adapter-core';
import { DiscoveryBackend } from './lib/backend/discovery-backend';
import { SvrooijBackend } from './lib/backend/svrooij-backend';
import type { SonosBackend, SonosDevice } from './lib/backend/sonos-backend';
import type {
    SonosAlarm,
    SonosBackendEvent,
    SonosDeviceState,
    SonosMediaEntry,
    SonosQueueEntry,
    SonosTopologyEvent,
} from './lib/backend/types';

import { TTS } from './lib/tts';
import { UsedResources } from './lib/used-resources';
import { isReachable } from './lib/reachability';
import { readBatteryStatus } from './lib/battery';
import { getHouseholdId } from './lib/household';
import { isSpeakerNotAnswering, RepeatFilter } from './lib/uncaught';
import { getButtonLock, getLed, getSleepTimer, setButtonLock, setLed, setSleepTimer } from './lib/speaker-settings';
import { COVER_MAX_SIZE, coverVersion, isImageData, pruneCoverCache, touchCoverFile } from './lib/cover-cache';
import { ChannelRegistry } from './lib/channel-registry';
import { removeFromGroup, speakersLeftGroup } from './lib/group-changes';
import { pairDescription, type StereoPair } from './lib/stereo-pairs';
import { readZoneGroupState, type ZoneTopology } from './lib/zone-topology';
import {
    getAlarmStates,
    getChannelStates,
    optionalStates,
    type OptionalFeature,
    type StateDefinition,
} from './lib/states';
import { alarmStateValues, applyAlarmSetting, newAlarm, nextAlarmStart, type AlarmLookup } from './lib/alarm-clock';
import { parseFormattedTime, toFormattedTime } from './lib/time';
import { COMMANDS, helpText } from './lib/help';
import {
    albumArtFromDidl,
    getMediaRoot,
    isDirectPlayUri,
    isLineInStreamUri,
    isTvStreamUri,
    matchesMusicService,
    mediaItem,
    nowPlayingLabels,
    streamContentFromDidl,
    tvAudioFormat,
    tvStreamUri,
} from './lib/content-directory';
import type { MediaBrowseItem, MediaBrowseResult } from './lib/content-directory';
import { encodeSmapiId, parseSmapiId } from './lib/smapi';
import { asText, findPlayer, isRoom, mediaListItems, type NamedPlayer, playTarget, soundSource } from './lib/standard';

const DEFAULT_IMAGE = `${__dirname}/../img/no-cover.png`;
/** A cover that does not arrive within this time is not waited for */
const COVER_TIMEOUT_MS = 15000;
const TV_IMAGE = `${__dirname}/../img/tv-cover.png`;

/** Information about one sonos device */
interface ChannelInfo {
    uuid: string;
    player: SonosDevice | null;
    duration: number;
    elapsed: number;
    obj: ioBroker.Object | null;
    elapsedTimer?: ioBroker.Interval | null;
    tvFormatTimer?: ioBroker.Interval | null;
}

/** Playback state of a player, extracted from the sonos playbackState */
interface PlaybackState {
    playing: boolean;
    paused: boolean;
    transitioning: boolean;
    stopped: boolean;
}

interface EnumRow {
    id: string;
    value?: any;
}

/** One device, found by the discovery */
interface FoundDevice {
    roomName: string;
    ip: string | null;
}

interface RecentTrack {
    title: string;
    artist: string;
    album: string;
    station: string;
    cover: string;
    uri: string;
    ts: number;
}

const RECENT_TRACKS_MAX = 25;

/** `media.play` and `speech.playSound` answer `{ok, pending: true}` when the speaker needs longer (rule 9) */
const STANDARD_ANSWER_MS = 12000;

/** A speaker for the commands of the shared catalog */
interface StandardPlayer extends NamedPlayer {
    roomId?: string;
    roomNames: string[];
    online: boolean;
    device: SonosDevice | undefined;
}

/** An answer of the commands of the shared catalog */
type StandardAnswer = Record<string, unknown>;

/** How often the HDMI audio format is re-read while the TV input is playing */
const TV_FORMAT_POLL_MS = 5000;
/** Debounce for {@link Sonos.resolveTvFormat}, so an event burst does not hit the speaker repeatedly */
const TV_FORMAT_CACHE_MS = 2000;

/** How often every speaker is checked for reachability, which drives `alive` */
const ALIVE_INTERVAL_MS = 30_000;
/** A speaker that does not accept a connection on its control port within this time counts as unreachable */
const ALIVE_TIMEOUT_MS = 3_000;
/** Failed checks in a row before `alive` turns false, so that one lost packet on Wi-Fi does not flip it */
const ALIVE_MAX_FAILURES = 2;
/** How often unused covers are removed from the cache */
const COVER_CACHE_PRUNE_MS = 24 * 3600 * 1000;
/** How often the alarms are read: `sonos-discovery` does not subscribe to their changes, so they are polled */
const ALARM_POLL_MS = 60_000;
/** How often the optional features of the speakers are read: battery, status LED and button lock */
const DEVICE_POLL_MS = 5 * 60_000;
/** How often the sleep timers are read; they count down, so this is how exact `sleep_timer` is */
const SLEEP_TIMER_POLL_MS = 60_000;

/**
 * How each {@link OptionalFeature} is read from a speaker
 *
 * Each returns the values of its states, or null if the speaker does not have the feature, and
 * throws if the speaker cannot be reached, so that it is asked again later.
 */
const OPTIONAL_FEATURES: Record<OptionalFeature, (ip: string) => Promise<Record<string, ioBroker.StateValue> | null>> =
    {
        battery: async ip => {
            const battery = await readBatteryStatus(ip);
            return battery && { battery_level: battery.level, battery_charging: battery.charging };
        },
        led: async ip => {
            const on = await getLed(`http://${ip}:1400`);
            return on === null ? null : { led: on };
        },
        button_lock: async ip => {
            const locked = await getButtonLock(`http://${ip}:1400`);
            return locked === null ? null : { button_lock: locked };
        },
    };

/** Grouping URI used when a player is a slave (`x-rincon:RINCON_...`) */
function isGroupingUri(uri: string | undefined): boolean {
    return /^x-rincon:RINCON_/i.test(String(uri || ''));
}

/** HDMI / line-in start with SetAVTransportURI. Play/Pause/Seek return HTTP 500. */
const TV_NO_TRANSPORT = new Set([
    'play',
    'pause',
    'stop',
    'next',
    'prev',
    'seek',
    'current_elapsed',
    'current_elapsed_s',
    'current_track_number',
    'shuffle',
    'repeat',
    'crossfade',
    'state_simple',
]);

/**
 * Find the ID of an enum (room) by its name
 *
 * @param enums rows of the enum object view
 * @param name name of the room, reported by sonos
 */
function enumName2Id(enums: EnumRow[], name: string): string {
    name = name.toLowerCase();

    for (let e = 0; e < enums.length; e++) {
        const common = enums[e]?.value?.common;

        if (common?.name) {
            if (typeof common.name === 'object') {
                for (const lang in common.name) {
                    if (common.name[lang]?.toLowerCase() === name) {
                        return enums[e].id;
                    }
                }
            } else if (common.name.toLowerCase() === name) {
                return enums[e].id;
            }
        }

        // very old enums have the name directly in the object
        const legacyName = enums[e]?.value?.name;

        if (legacyName) {
            if (typeof legacyName === 'object') {
                for (const lang in legacyName) {
                    if (legacyName[lang]?.toLowerCase() === name) {
                        return enums[e].id;
                    }
                }
            } else if (legacyName.toLowerCase() === name) {
                return enums[e].id;
            }
        }
    }

    return '';
}

/**
 * Convert the sonos playback state into flags
 *
 * @param playbackState playback state, reported by sonos
 */
function getPlaybackState(playbackState: string): PlaybackState {
    return {
        playing: playbackState === 'PLAYING',
        paused: playbackState === 'PAUSED_PLAYBACK',
        transitioning: playbackState === 'TRANSITIONING',
        stopped: playbackState === 'STOPPED',
    };
}

class Sonos extends utils.Adapter {
    /** Channels whose `alive` must be set to false (and `unreach` to true) by unload */
    private readonly aliveChannels: string[] = [];
    /** Failed reachability checks in a row, keyed by channel */
    private readonly aliveFailures: Record<string, number> = {};
    private aliveCheckRunning = false;
    /** Set by unload. The start may still be running then and must not start timers or the backend any more */
    private unloading = false;
    /** True after playlists were loaded at least once */
    private playlistsLoaded = false;
    /** All known devices with the IP address (dots replaced by underscores) as key */
    private channels: Record<string, ChannelInfo> = {};
    /** Binds every channel to the UUID of its speaker, so that it keeps the channel under a new address (#140) */
    private readonly channelRegistry = new ChannelRegistry(
        (channel, uuid) => {
            this.log.debug(`Channel root.${channel} belongs to the speaker ${uuid}`);
            this.extendObject(`root.${channel}`, { native: { uuid } }, err => {
                if (err) {
                    this.log.warn(`Cannot store the speaker of root.${channel}: ${err.message}`);
                }
            });
        },
        (channel, uuid, ipChannel) =>
            this.log.info(
                `The speaker of root.${channel} has the address ${ipChannel.replace(/_/g, '.')} now - it keeps its channel`,
            ),
    );
    private backend: SonosBackend | null = null;
    private usedResources: UsedResources | null = null;
    private lastCover: Record<string, string | null> = {};
    /** Coordinator of every speaker after the last topology change, to notice who left a group (#121) */
    private readonly groupCoordinator: Record<string, string> = {};
    private lastTvFormat: Record<string, string> = {};
    private lastTvFormatFetch: Record<string, number> = {};
    /** Last value written to `current_artist` while on the TV input, keyed by channel */
    private lastTvFormatWritten: Record<string, string> = {};
    private readonly lastHistoryKey: Record<string, string> = {};
    private cacheDir = '';
    private currentFileNum = 0;
    private readonly queues: Record<string, SonosQueueEntry[]> = {};
    /** Running announcement per device uuid. It used to be attached to the player object itself. */
    private readonly tts: Record<string, TTS> = {};
    /** IDs of the alarms that have objects; null until the alarms were read once */
    private alarmIds: Set<number> | null = null;
    /** Name of every alarm channel, so that it is only rewritten when the room or the time changed */
    private readonly alarmNames: Record<number, string> = {};
    /** Alarm commands and refreshes run one after another: an update always writes the whole alarm */
    private alarmTask: Promise<void> = Promise.resolve();
    private alarmRefreshQueued = false;
    /** Last error of reading the alarms, so that a speaker that is away is not reported every minute */
    private alarmError = '';
    /** Per channel: which optional features the speaker has; a feature is missing while that is not known yet */
    private readonly features: Record<string, Partial<Record<OptionalFeature, boolean>>> = {};
    /** Stereo pair of every paired channel, with the channel of the partner */
    private readonly stereoPairs: Record<string, StereoPair & { partner: string }> = {};
    /** The topology is read after every topology change, which come in bursts: one read at a time */
    private topologyRefreshRunning = false;
    private topologyRefreshQueued = false;
    /** Speakers at the address of a channel that still belongs to another speaker, reported once (#140) */
    private readonly reportedConflicts = new Set<string>();
    /** Uncaught errors of speakers that did not answer, reported once an hour each (#432) */
    private readonly uncaughtRepeats = new RepeatFilter();

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({
            ...options,
            name: 'sonos',
            // A speaker that did not answer, where sonos-discovery has no .catch(), must not stop the adapter (#432)
            error: (err: unknown): boolean => {
                if (!isSpeakerNotAnswering(err)) {
                    return false;
                }
                const message = err instanceof Error ? err.message : String(err);
                if (this.uncaughtRepeats.report(message)) {
                    this.log?.warn(`A SONOS speaker did not answer, the adapter goes on: ${message}`);
                }
                this.log?.debug(`Not answered: ${(err as Error)?.stack || message}`);
                return true;
            },
        });

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private async onReady(): Promise<void> {
        try {
            await this.clearLegacyBinaryStates();
        } catch (e: any) {
            this.log.warn(`Could not clear legacy binary states: ${e.message}`);
        }

        // the "root" device object is created by js-controller from "instanceObjects" in io-package.json
        await this.main();
    }

    private onUnload(callback: () => void): void {
        this.unloading = true;
        try {
            this.aliveChannels.forEach(channel => {
                void this.setState(`root.${channel}.alive`, false, true);
                void this.setState(`root.${channel}.unreach`, true, true);
            });

            Object.keys(this.channels).forEach(ip => {
                if (this.channels[ip]?.elapsedTimer) {
                    this.clearInterval(this.channels[ip].elapsedTimer);
                    this.channels[ip].elapsedTimer = null;
                }
                if (this.channels[ip]?.tvFormatTimer) {
                    this.clearInterval(this.channels[ip].tvFormatTimer);
                    this.channels[ip].tvFormatTimer = null;
                }
            });

            this.log.info('terminating');

            if (this.backend) {
                Object.keys(this.tts).forEach(uuid => {
                    this.tts[uuid].destroy();
                    delete this.tts[uuid];
                });

                this.backend.dispose();
                this.backend = null;
            }

            this.usedResources?.dispose();
            this.usedResources = null;

            callback();
        } catch {
            callback();
        }
    }

    // id = sonos.0.192_168_1_55.state
    private onStateChange(_id: string, state: ioBroker.State | null | undefined): void {
        if (!state || state.ack) {
            return;
        }

        this.log.info(`try to control id ${_id} with ${JSON.stringify(state)}`);

        const alarmPrefix = `${this.namespace}.alarms.`;
        if (_id.startsWith(alarmPrefix)) {
            void this.controlAlarm(_id.substring(alarmPrefix.length), state.val);
            return;
        }

        // Try to find the object
        const id = this.idToDCS(_id);

        if (!id?.channel || !this.channels[id.channel]) {
            return;
        }

        let value: any = state.val;

        if (value === 'false') {
            value = false;
        }
        if (value === 'true') {
            value = true;
        }
        if (parseInt(value) === value) {
            value = parseInt(value);
        }

        // a setting of this adapter, there is nothing to send to the speaker
        if (id.state === 'autoplay') {
            void this.setStateAsync(`root.${id.channel}.autoplay`, !!value, true);
            return;
        }

        // settings of the device itself: they also work for a Boost or a Bridge, which no library lists as player
        if (id.state === 'led' || id.state === 'button_lock') {
            const { channel, state: setting } = id;
            this.setDeviceSwitch(channel, setting, !!value)
                .then(() => this.log.debug(`command done: ${setting} on ${channel}`))
                .catch(e => this.log.error(`Cannot execute command ${setting} on ${channel}: ${e}`));
            return;
        }

        let player = this.channels[id.channel].player;

        if (!player) {
            player = this.backend?.getDeviceByUuid(this.channels[id.channel].uuid) || null;
            this.channels[id.channel].player = player;
        }

        if (!player) {
            // sonos-discovery does not list the hidden speaker of a stereo pair at all
            const pair = this.stereoPairs[id.channel];
            if (pair?.invisible) {
                const partnerIp = pair.partnerIp || pair.partner.replace(/_/g, '.');
                const use = this.channels[pair.partner]
                    ? `use the states of root.${pair.partner}`
                    : `add ${partnerIp} to the devices in the settings and use its states`;
                this.log.warn(
                    `Cannot control root.${id.channel}: it is the ${pair.role} speaker of a stereo pair, which SONOS controls through ${partnerIp} only - ${use}`,
                );
                return;
            }
            this.log.warn(`SONOS "${id.channel}"/"${this.channels[id.channel].uuid}" not found`);
            this.backend?.devices.forEach(p => this.log.debug(`UUID: ${p.uuid} in ${p.roomName} / ${p.baseUrl}`));
            return;
        }

        // Only grouped members send transport to the master. A standalone room
        // (or the group coordinator itself) always controls its own playback.
        const media = player.coordinator;
        const mediaIp = media.channel || id.channel;
        const onTv = isTvStreamUri(media.transportUri) || isTvStreamUri(player.transportUri);

        if (onTv && TV_NO_TRANSPORT.has(id.state)) {
            this.log.warn(`Ignored "${id.state}" on ${id.channel}: the TV input has no transport control`);
            return;
        }
        if (onTv && id.state === 'state') {
            const action = String(value || '').toLowerCase();
            if (['play', 'pause', 'stop', 'next', 'previous'].includes(action)) {
                this.log.warn(`Ignored state="${action}" on ${id.channel}: the TV input has no transport control`);
                return;
            }
        }

        let promise: Promise<unknown> | undefined;

        if (id.state === 'state_simple') {
            promise = value ? media.play() : media.pause();
        } else if (id.state === 'current_track_number') {
            promise = media.seekTrack(value);
        } else if (id.state === 'shuffle') {
            promise = media.setShuffle(!!value);
        } else if (id.state === 'crossfade') {
            promise = media.setCrossfade(!!value);
        } else if (id.state === 'repeat') {
            if (value === 0 || value === '0') {
                promise = media.setRepeat('none');
            } else if (value === 1 || value === '1') {
                promise = media.setRepeat('all');
            } else if (value === 2 || value === '2') {
                promise = media.setRepeat('one');
            } else {
                promise = media.setRepeat(value);
            }
        } else if (id.state === 'play') {
            if (value) {
                promise = media.play();
            }
        } else if (id.state === 'stop') {
            if (value) {
                promise = media.pause();
            }
        } else if (id.state === 'pause') {
            if (value) {
                promise = media.pause();
            }
        } else if (id.state === 'next') {
            if (value) {
                promise = media.next();
            }
        } else if (id.state === 'prev') {
            if (value) {
                promise = media.previous();
            }
        } else if (id.state === 'seek') {
            let percent = parseFloat(value);
            if (percent < 0) {
                percent = 0;
            }
            if (percent > 100) {
                percent = 100;
            }
            const duration = this.channels[mediaIp]?.duration || this.channels[id.channel].duration;
            promise = media.seekTime(Math.round((duration * percent) / 100));
        } else if (id.state === 'current_elapsed') {
            promise = media.seekTime(parseInt(value, 10));
        } else if (id.state === 'current_elapsed_s') {
            const seconds = parseFormattedTime(String(value));
            if (seconds === null) {
                this.log.error(`Invalid elapsed time: ${value}`);
                return;
            }
            promise = media.seekTime(seconds);
        } else if (id.state === 'muted') {
            promise = player.setMute(!!value);
        } else if (id.state === 'volume') {
            promise = player.setVolume(value);
        } else if (id.state === 'treble') {
            promise = player.setTreble(value);
        } else if (id.state === 'bass') {
            promise = player.setBass(value);
        } else if (id.state === 'night_mode') {
            promise = player.setNightMode(!!value);
        } else if (id.state === 'speech_enhancement') {
            promise = player.setSpeechEnhancement(!!value);
        } else if (id.state === 'state') {
            // stop, play, pause, next, previous, mute, unmute
            if (value && typeof value === 'string') {
                switch (value.toLowerCase()) {
                    case 'stop':
                        promise = media.pause();
                        break;
                    case 'play':
                        promise = media.play();
                        break;
                    case 'pause':
                        promise = media.pause();
                        break;
                    case 'next':
                        promise = media.next();
                        break;
                    case 'previous':
                        promise = media.previous();
                        break;
                    case 'mute':
                        promise = player.setMute(true);
                        break;
                    case 'unmute':
                        promise = player.setMute(false);
                        break;
                    default:
                        this.log.warn(`Unknown state: ${value}`);
                        break;
                }
            } else {
                this.log.warn(`Invalid state: ${value}`);
            }
        } else if (id.state === 'favorites_set') {
            const favorite = (value || '').toString().trim();

            if (!favorite) {
                this.log.warn('favorites_set called without valid favorite name - ignored');
            } else {
                promise = this.isAutoplay(id.channel)
                    .then(autoplay => media.playFavorite(favorite, autoplay))
                    .then(async () => {
                        await this.setState(
                            { device: 'root', channel: mediaIp, state: 'current_album' },
                            { val: favorite, ack: true },
                        );
                        await this.setState(
                            { device: 'root', channel: mediaIp, state: 'current_artist' },
                            { val: favorite, ack: true },
                        );
                    })
                    .catch(error => this.log.error(`Cannot replaceWithFavorite: ${error}`));
            }
        } else if (id.state === 'playlist_set') {
            const playlist = (value || '').toString().trim();

            if (!playlist) {
                this.log.warn('playlist_set called without valid playlist name - ignored');
            } else {
                promise = this.isAutoplay(id.channel)
                    .then(autoplay => media.playPlaylist(playlist, autoplay))
                    .then(async () => {
                        await this.setState(
                            { device: 'root', channel: mediaIp, state: 'current_album' },
                            { val: playlist, ack: true },
                        );
                        await this.setState(
                            { device: 'root', channel: mediaIp, state: 'current_artist' },
                            { val: playlist, ack: true },
                        );
                    })
                    .catch(error => this.log.error(`Cannot replaceWithPlaylist: ${error}`));
            }
        } else if (id.state === 'tts') {
            this.log.debug(`Play TTS file ${value} on ${id.channel}`);
            void this.text2speech(value, id.channel);
        } else if (id.state === 'add_to_group') {
            promise = this.addToGroup(value, media);
        } else if (id.state === 'remove_from_group') {
            promise = this.removeFromGroup(value, media);
        } else if (id.state === 'coordinator') {
            if (value === id.channel) {
                promise = player.leaveGroup();
            } else {
                const coordinator = this.getPlayerByName(value);
                promise = coordinator
                    ? player.setTransportUri(`x-rincon:${coordinator.uuid}`)
                    : Promise.reject(new Error(`Player "${value}" not found`));
            }
        } else if (id.state === 'group_volume') {
            try {
                promise = media.setGroupVolume(value);
            } catch (err) {
                this.log.warn(`Cannot set group volume: ${err}`);
            }
        } else if (id.state === 'group_muted') {
            promise = media.setGroupMute(!!value);
        } else if (id.state === 'play_uri') {
            const uri = String(value || '').trim();
            if (uri && !isGroupingUri(uri)) {
                promise = this.startAvTransport(media, uri);
            }
        } else if (id.state === 'media_browse') {
            promise = this.handleMediaBrowse(media, mediaIp, String(value || ''), player);
        } else if (id.state === 'media_play') {
            promise = this.handleMediaPlay(media, String(value || ''), player);
        } else if (id.state === 'sleep_timer') {
            promise = this.setGroupSleepTimer(media, value);
        } else {
            this.log.warn(`try to control unknown id ${JSON.stringify(id)}`);
        }

        promise
            ?.then(() => this.log.debug(`command done: ${id.state} on ${id.channel}`))
            .catch(e => this.log.error(`Cannot execute command ${id.state} on ${id.channel}: ${e}`));
    }

    // New message arrived. obj is array with current messages
    private onMessage(obj: ioBroker.Message): void {
        if (!obj) {
            return;
        }

        // the command sends its own answer
        let answered = false;

        switch (obj.command) {
            case 'help':
                // what the instance offers, for an AI agent (e.g. ioBroker.pi-agent)
                if (obj.callback) {
                    this.sendTo(
                        obj.from,
                        obj.command,
                        { help: helpText(this.namespace), commands: COMMANDS },
                        obj.callback,
                    );
                    answered = true;
                }
                break;

            case 'send':
                if (obj.message) {
                    void this.text2speech(obj.message as string);
                }
                break;

            case 'browse':
                if (obj.callback) {
                    answered = true;
                    this.browseDevices(obj).catch(e => this.log.error(`Cannot browse: ${e}`));
                }
                break;

            case 'sonos:getRooms':
                if (obj.callback) {
                    // Used by the ioBroker.devices widgets to fill their room picker. The shape
                    // `{ value, label }` is what the json-config `selectSendTo` control expects.
                    // `value` is the channel name (the IP with underscores), because every state
                    // of a player lives under `sonos.<instance>.root.<value>`.
                    this.sendTo(obj.from, obj.command, this.getRoomList(), obj.callback);
                    answered = true;
                }
                break;

            // the commands of the shared catalog (HELP.md of ioBroker.assistant); they answer themselves
            case 'getPlayers':
            case 'getMedia':
            case 'play':
            case 'playSound':
                answered = true;
                this.answerStandard(obj);
                break;

            default:
                this.log.warn(`Unknown command: ${obj.command}`);
                // the message itself as answer looked like success to a caller (e.g. an AI agent)
                if (obj.callback) {
                    this.sendTo(
                        obj.from,
                        obj.command,
                        { error: `Unknown command: ${obj.command}`, commands: COMMANDS.map(item => item.command) },
                        obj.callback,
                    );
                    answered = true;
                }
                break;
        }

        if (!answered && obj.callback) {
            this.sendTo(obj.from, obj.command, obj.message, obj.callback);
        }
    }

    /**
     * The configured players as `{ value, label }` pairs.
     *
     * `value` is the channel name - the IP address with the dots replaced by underscores, which
     * is how the adapter names the channels under `root`. `label` is the configured name, falling
     * back to the IP address, exactly like the `common.name` of the channel object.
     */
    private getRoomList(): { value: string; label: string }[] {
        return (this.config.devices || [])
            .filter(device => device.ip)
            .map(device => ({
                value: device.ip.replace(/[.\s]+/g, '_'),
                label: device.name?.trim() || device.ip,
            }))
            .sort((a, b) => a.label.localeCompare(b.label));
    }

    /**
     * The commands of the shared catalog of ioBroker.assistant: media.getPlayers, media.getMedia, media.play and
     * speech.playSound. Every message with a callback gets an answer, also on errors.
     *
     * @param obj the message
     */
    private answerStandard(obj: ioBroker.Message): void {
        const message = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as Record<string, unknown>;
        const reply = (answer: StandardAnswer): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
        };
        let promise: Promise<StandardAnswer>;
        if (obj.command === 'getPlayers') {
            promise = this.standardPlayers().then(players => ({
                players: players.map(player => ({
                    id: player.id,
                    name: player.name,
                    room: player.roomNames[0],
                    roomId: player.roomId,
                    online: player.online,
                    active: player.device?.coordinator.state?.playbackState === 'PLAYING',
                    kinds: ['audio'],
                })),
            }));
        } else if (obj.command === 'getMedia') {
            promise = this.standardGetMedia(message);
        } else if (obj.command === 'play') {
            promise = this.standardPlay(message);
        } else {
            promise = this.standardPlaySound(message);
        }
        promise.then(reply).catch(e => {
            this.log.warn(`Cannot execute ${obj.command}: ${e}`);
            reply({ error: `Cannot execute ${obj.command}: ${e instanceof Error ? e.message : String(e)}` });
        });
    }

    /** The configured speakers with their room (an ioBroker room that holds the channel, else the one of the settings) */
    private async standardPlayers(): Promise<StandardPlayer[]> {
        const rooms = Object.values((await this.getForeignObjectsAsync('enum.rooms.*', 'enum')) || {});
        const lang = (this as unknown as { language?: string }).language || 'en';
        return Promise.all(
            (this.config.devices || [])
                .filter(device => device.ip)
                .map(async device => {
                    const id = device.ip.replace(/[.\s]+/g, '_');
                    const channel = `${this.namespace}.root.${id}`;
                    const room =
                        rooms.find(item =>
                            item.common?.members?.some(
                                member => member === channel || member.startsWith(`${channel}.`),
                            ),
                        ) || rooms.find(item => item._id === device.room);
                    const name = room?.common?.name;
                    const roomNames =
                        name && typeof name === 'object'
                            ? [name[lang as ioBroker.Languages] || name.en, ...Object.values(name)].filter(Boolean)
                            : name
                              ? [name]
                              : [];
                    const player = this.backend?.getDeviceByChannel(id);
                    const alive = await this.getStateAsync(`root.${id}.alive`);
                    return {
                        id,
                        name: device.name?.trim() || device.ip,
                        names: [player?.roomName || '', device.ip].filter(Boolean),
                        roomId: room?._id,
                        roomNames: [...new Set(roomNames)],
                        online: !!alive?.val,
                        device: player,
                    };
                }),
        );
    }

    /**
     * media.getMedia {list, search?, limit?, offset?}: the favorites or the SONOS playlists of the household
     *
     * @param message the parameters
     */
    private async standardGetMedia(message: Record<string, unknown>): Promise<StandardAnswer> {
        const list = asText(message.list);
        if (list !== 'favorites' && list !== 'playlists') {
            return {
                error: list ? `The list "${list}" is not supported: favorites or playlists` : 'Give the list',
                reason: list ? 'NOT_SUPPORTED' : 'BAD_REQUEST',
            };
        }
        if (!this.backend) {
            return { error: 'Not connected to the SONOS speakers', reason: 'NOT_CONNECTED' };
        }
        const entries = list === 'favorites' ? await this.backend.getFavorites() : await this.backend.getPlaylists();
        const offset = Math.max(0, parseInt(String(message.offset), 10) || 0);
        const limit = Math.max(1, parseInt(String(message.limit), 10) || 100);
        return {
            items: mediaListItems(entries, list, asText(message.search)).slice(offset, offset + limit),
        };
    }

    /**
     * media.play {uri?, device?, positionSec?, shuffle?}: plays and answers when the speaker plays (rule 9)
     *
     * @param message the parameters
     */
    private async standardPlay(message: Record<string, unknown>): Promise<StandardAnswer> {
        const started = Date.now();
        if (!this.backend) {
            return { error: 'Not connected to the SONOS speakers', reason: 'NOT_CONNECTED' };
        }
        const players = await this.standardPlayers();
        const devices = players.map(player => player.name);
        let target: StandardPlayer;
        if (message.device) {
            const found = findPlayer(players, asText(message.device));
            if ('error' in found) {
                return found.reason === 'AMBIGUOUS' ? { ...found } : { ...found, reason: 'DEVICE_NOT_FOUND', devices };
            }
            target = found.player;
        } else if (players.length === 1) {
            target = players[0];
        } else {
            return { error: 'Name the speaker to play on (device)', reason: 'NO_ACTIVE_DEVICE', devices };
        }
        if (!target.device) {
            return target.online
                ? { error: `${target.name} cannot be controlled (pair_partner?)`, reason: 'DEVICE_NOT_CONTROLLABLE' }
                : { error: `${target.name} is offline`, reason: 'NOT_CONNECTED' };
        }

        const media = target.device.coordinator;
        const what = playTarget(message.uri);
        const before = media.state?.playbackState;
        if ('resume' in what) {
            await media.play();
        } else if ('favorite' in what) {
            await media.playFavorite(what.favorite, true);
        } else if ('playlist' in what) {
            await media.playPlaylist(what.playlist, true);
        } else {
            // a favorite needs its metadata, e.g. a radio station
            const favorite = (await this.backend.getFavorites()).find(entry => entry.uri === what.uri);
            await this.handleMediaPlay(
                media,
                JSON.stringify({ uri: what.uri, metadata: favorite?.metadata || '' }),
                target.device,
            );
        }

        // something else played before: wait until the speaker reported the change
        let changed = before !== 'PLAYING' || 'resume' in what;
        let playing = false;
        while (Date.now() - started < STANDARD_ANSWER_MS && this.backend) {
            const state = media.state?.playbackState;
            changed ||= state !== 'PLAYING';
            if (state === 'PLAYING' && (changed || Date.now() - started > 2000)) {
                playing = true;
                break;
            }
            await this.delay(250);
        }

        if (message.shuffle !== undefined) {
            await media.setShuffle(!!message.shuffle).catch(e => this.log.warn(`Cannot set shuffle: ${e}`));
        }
        const position = parseFloat(String(message.positionSec));
        if (!Number.isNaN(position)) {
            await media.seekTime(Math.round(position)).catch(e => this.log.warn(`Cannot seek: ${e}`));
        }
        const device = { id: target.id, name: target.name };
        return playing ? { ok: true, device } : { ok: true, pending: true, device };
    }

    /**
     * speech.playSound {url | file, device?, room?, volume?}: plays a sound over what plays, then that goes on.
     * Answers when it was played (rule 9).
     *
     * @param message the parameters
     */
    private async standardPlaySound(message: Record<string, unknown>): Promise<StandardAnswer> {
        if (!this.backend) {
            return { error: 'Not connected to the SONOS speakers', reason: 'NOT_CONNECTED' };
        }
        const source = soundSource(message.url, message.file, message.contentType);
        if ('error' in source) {
            return source;
        }
        let volume: number | null = null;
        if (message.volume !== undefined && message.volume !== null && message.volume !== '') {
            volume = Number(message.volume);
            if (Number.isNaN(volume) || volume < 0 || volume > 100) {
                return { error: 'volume must be 0..100', reason: 'BAD_REQUEST' };
            }
        }

        const players = await this.standardPlayers();
        let targets = players;
        if (message.device) {
            const found = findPlayer(players, asText(message.device));
            if ('error' in found) {
                return { ...found };
            }
            targets = [found.player];
        } else if (message.room) {
            targets = players.filter(player => isRoom(player.roomId, player.roomNames, asText(message.room)));
            if (!targets.length) {
                const rooms = players.map(player => player.roomNames[0]).filter(Boolean);
                return {
                    error: `No speaker in the room "${asText(message.room)}"`,
                    reason: 'NOT_FOUND',
                    candidates: [...new Set(rooms)],
                };
            }
        }
        targets = targets.filter(player => player.device);
        if (!targets.length) {
            return { error: 'The speakers are not reachable', reason: 'NOT_CONNECTED' };
        }

        let url: string;
        if ('url' in source) {
            url = source.url;
        } else {
            if (!this.config.webServer) {
                return { error: 'Set the web server in the settings to play files', reason: 'NOT_SUPPORTED' };
            }
            let data: Buffer;
            let ext: string;
            if ('data' in source) {
                ({ data, ext } = source);
            } else if ('storage' in source) {
                const file = await this.readFileAsync(source.storage.adapter, source.storage.path);
                if (file.file === null || file.file === undefined) {
                    return {
                        error: `File ${source.storage.adapter}/${source.storage.path} is empty or not found`,
                        reason: 'NOT_FOUND',
                    };
                }
                data = Buffer.isBuffer(file.file) ? file.file : Buffer.from(file.file, 'binary');
                ext = path.extname(source.storage.path).slice(1) || 'mp3';
            } else {
                data = fs.readFileSync(source.hostFile);
                ext = path.extname(source.hostFile).slice(1) || 'mp3';
            }
            url = await this.publishSound(data, ext);
        }

        const devices = targets.map(player => player.name);
        let timer: ioBroker.Timeout | undefined;
        const played = Promise.all(
            targets.map(
                player =>
                    new Promise<string | undefined>(resolve =>
                        this.playOnSonos(url, player.device!.uuid, volume, resolve),
                    ),
            ),
        );
        const outcome = await Promise.race([
            played,
            new Promise<null>(resolve => (timer = this.setTimeout(() => resolve(null), STANDARD_ANSWER_MS))),
        ]);
        if (timer) {
            this.clearTimeout(timer);
        }
        if (!outcome) {
            return { ok: true, pending: true, devices };
        }
        const errors = outcome.filter(Boolean);
        return errors.length === outcome.length
            ? { error: `Cannot play the sound: ${errors[0]}` }
            : { ok: true, devices: devices.filter((_name, i) => !outcome[i]) };
    }

    /**
     * Put a sound into the files of the adapter, where the speakers fetch it through the web server of the settings
     *
     * @param data the content of the file
     * @param ext the extension of the file, e.g. mp3
     * @returns the URL of the file
     */
    private async publishSound(data: Buffer, ext: string): Promise<string> {
        const id = `/TTS/${this.namespace}/tts${this.currentFileNum++}.${ext}`;
        if (this.currentFileNum > 10) {
            this.currentFileNum = 0;
        }
        await this.writeFileAsync(this.name, id, data);
        const obj = await this.getForeignObjectAsync(this.config.webServer);
        if (!obj?.native || !this.backend) {
            throw new Error(`Web server ${this.config.webServer} not found`);
        }
        return `http${obj.native.secure ? 's' : ''}://${this.backend.localEndpoint}:${obj.native.port as number}/${
            this.name
        }${id}`;
    }

    /** Merge the devices, found by the discovery, into the configured devices and answer the message */
    private async browseDevices(obj: ioBroker.Message): Promise<void> {
        const list = this.browse();

        // get all rooms
        const rooms = await this.getObjectViewAsync('system', 'enum', {
            startkey: 'enum.rooms.',
            endkey: 'enum.rooms.香',
        });

        // merge data together
        let message: { devices: ioBroker.SonosDeviceConfig[] } = { devices: [] };

        if (obj.message) {
            if (typeof obj.message === 'object') {
                message = obj.message as { devices: ioBroker.SonosDeviceConfig[] };
            } else {
                try {
                    message = JSON.parse(obj.message as string);
                } catch {
                    // ignore
                    message = { devices: [] };
                }
            }
        }

        const devices = message.devices || [];

        // merge devices
        list.forEach(item => {
            if (item.ip && !devices.find(it => it.ip === item.ip)) {
                devices.push({
                    name: item.roomName,
                    room: enumName2Id(rooms.rows, item.roomName),
                    ip: item.ip,
                });
            }
        });

        this.sendTo(obj.from, obj.command, { native: { devices } }, obj.callback);
    }

    /** Get all devices, that are currently known by the discovery */
    private browse(): FoundDevice[] {
        const result: FoundDevice[] = [];

        this.backend?.devices.forEach(player => {
            // A speaker that moved to another address is configured already, under the address of its
            // channel - offered with the new one, it would get a second channel (#140)
            const channel = player.channel;
            if (channel && this.channels[channel] && player.ip && channel !== player.ip.replace(/[.\s]+/g, '_')) {
                return;
            }
            result.push({
                roomName: player.roomName,
                ip: player.ip,
            });
        });

        return result;
    }

    /** Clear legacy binary states, as we migrated to files */
    private async clearLegacyBinaryStates(): Promise<void> {
        const coverStates = await this.getStatesAsync('*.cover_png');
        const ttsStates = await this.getStatesAsync('TTS.tts*');

        for (const id of [...Object.keys(coverStates), ...Object.keys(ttsStates)]) {
            await this.delObjectAsync(id);
        }
    }

    /**
     * Create the channel of a speaker with all its states, if it does not exist
     *
     * @returns ID of the channel, e.g. "root.192_168_1_10"
     */
    private async createSonosChannel(name: string | undefined, ip: string, room?: string): Promise<string> {
        const states = getChannelStates();
        const id = ip.replace(/[.\s]+/g, '_');

        await this.setObjectNotExistsAsync(`root.${id}`, {
            type: 'channel',
            common: {
                role: 'media.music',
                name: name || ip,
            },
            native: {
                ip,
            },
        });

        if (room) {
            await this.addChannelToEnumAsync('room', room, 'root', id);
        }

        for (const state of Object.keys(states)) {
            await this.createSonosState(id, state, states[state]);
        }

        return `root.${id}`;
    }

    /**
     * Create a state of a speaker, if it does not exist. js-controller sets the default value (#238)
     *
     * @param channelId ID of the channel (IP address with underscores)
     * @param state name of the state
     * @param definition common part of the state
     */
    private async createSonosState(channelId: string, state: string, definition: StateDefinition): Promise<void> {
        await this.setObjectNotExistsAsync(`root.${channelId}.${state}`, {
            type: 'state',
            common: { name: state, ...definition } as ioBroker.StateCommon,
            native: {},
        });
    }

    /**
     * Create the states of a channel, that do not exist: e.g. if they were deleted manually
     * or if they were added in a newer version of the adapter
     *
     * @param id ID of the channel (IP address with underscores)
     */
    private async checkChannelStates(id: string): Promise<void> {
        let existingStates: ioBroker.StateObject[];

        try {
            existingStates = await this.getStatesOfAsync('root', id);
        } catch (err: any) {
            this.log.error(`Cannot read states of root.${id}: ${err.message}`);
            return;
        }

        const prefix = `${this.namespace}.root.${id}.`;
        const existingIds = (existingStates || []).map(obj => obj._id.substring(prefix.length));
        const states = getChannelStates();
        const missingIds = Object.keys(states).filter(state => !existingIds.includes(state));

        if (missingIds.length) {
            this.log.info(`Create missing states of root.${id}: ${missingIds.join(', ')}`);

            for (const state of missingIds) {
                await this.createSonosState(id, state, states[state]);
            }
        }
    }

    private async syncConfig(): Promise<void> {
        this.channels = {};
        this.channelRegistry.clear();
        try {
            await this.syncChannels();
        } finally {
            // the channels known now, with their speaker if it was bound before (#140)
            for (const [id, info] of Object.entries(this.channels)) {
                this.channelRegistry.addChannel(id, (info.obj?.native?.uuid as string) || '');
            }
        }
    }

    private async syncChannels(): Promise<void> {
        const devices = await this.getDevicesAsync();

        this.log.debug(`Initialize known devices: ${JSON.stringify(devices)}`);

        if (!devices?.length) {
            for (const device of this.config.devices || []) {
                if (!device.ip) {
                    continue;
                }
                const channelId = await this.createSonosChannel(device.name, device.ip, device.room);
                const _obj = await this.getObjectAsync(channelId);

                if (_obj) {
                    const sId = (_obj.native.ip as string).replace(/[.\s]+/g, '_');
                    this.aliveChannels.push(sId);
                    this.channels[sId] = {
                        uuid: '',
                        player: null,
                        duration: 0,
                        elapsed: 0,
                        obj: _obj,
                    };
                }
            }
            return;
        }

        // Go through all devices
        for (const device of devices) {
            const _channels = await this.getChannelsOfAsync(device.common.name as string);
            const configToDelete: string[] = [];
            const configToAdd: string[] = (this.config.devices || []).map(item => item.ip);

            if (_channels) {
                this.log.debug(`Channels of ${device.common.name as string}: ${JSON.stringify(_channels)}`);

                for (const channel of _channels) {
                    this.log.debug(`Process channel: ${channel._id}`);
                    const ip: string = channel.native.ip;
                    const id = ip.replace(/[.\s]+/g, '_');
                    const pos = configToAdd.indexOf(ip);

                    if (pos === -1) {
                        configToDelete.push(ip);
                        continue;
                    }

                    // the channel exists, but some of its states could be missing
                    await this.checkChannelStates(id);
                    configToAdd.splice(pos, 1);

                    // Check name and room
                    for (const configDevice of this.config.devices || []) {
                        if (configDevice.ip !== ip) {
                            continue;
                        }

                        if (channel.common.name !== (configDevice.name || configDevice.ip)) {
                            await this.extendObjectAsync(channel._id, {
                                common: {
                                    name: configDevice.name || configDevice.ip,
                                },
                                type: 'channel',
                            });
                        }

                        if (configDevice.room) {
                            // BF 2021.12.20: there is an error in js-controller 3.3
                            this.addChannelToEnum('room', configDevice.room, 'root', id);
                            // When js-controller 4.x will be common, replace it with
                            // await this.addChannelToEnumAsync('room', configDevice.room, 'root', id);
                        } else {
                            try {
                                await this.deleteChannelFromEnumAsync('room', 'root', id);
                            } catch (err: any) {
                                this.log.error(`Cannot delete channel from enum: ${err.message}`);
                            }
                        }
                    }

                    this.channels[id] = {
                        uuid: '',
                        player: null,
                        duration: 0,
                        elapsed: 0,
                        obj: channel,
                    };

                    await this.setAlive(id, false);
                    this.aliveChannels.push(id);
                }
            }

            for (const configDevice of this.config.devices || []) {
                if (configDevice.ip && configToAdd.includes(configDevice.ip)) {
                    const channelId = await this.createSonosChannel(
                        configDevice.name,
                        configDevice.ip,
                        configDevice.room,
                    );
                    const _obj = await this.getObjectAsync(channelId);

                    if (_obj) {
                        const sId = (_obj.native.ip as string).replace(/[.\s]+/g, '_');
                        this.aliveChannels.push(sId);

                        this.channels[sId] = {
                            uuid: '',
                            player: null,
                            duration: 0,
                            elapsed: 0,
                            obj: _obj,
                        };
                    }
                }
            }

            for (const ip of configToDelete) {
                if (ip) {
                    const _id = ip.replace(/[.\s]+/g, '_');
                    await this.deleteChannelFromEnumAsync('room', 'root', _id);
                    await this.delObjectAsync(`root.${_id}`, { recursive: true });
                }
            }
        }
    }

    private async text2speech(fileName: string, sonosIp?: string): Promise<void> {
        // Extract volume
        let volume: string | null = null;

        fileName = String(fileName ?? '');

        const pos = fileName.indexOf(';');
        if (pos !== -1) {
            volume = fileName.substring(0, pos);
            fileName = fileName.substring(pos + 1);
        }

        fileName = fileName.trim();

        if (sonosIp) {
            sonosIp = sonosIp.replace(/[.\s]+/g, '_');
        }

        if (!fileName) {
            // an empty value stops the running announcement
            this.log.debug('Stop TTS');
            this.stopTTS(sonosIp);
            return;
        }

        // play http/https urls directly on sonos device
        if (fileName.match(/^https?:\/\//)) {
            this.playOnAllPlayers(fileName, sonosIp, volume);
            return;
        }

        if (!this.config.webServer) {
            this.log.warn('Web server must be enabled to play local TTS files');
            return;
        }

        const parts = fileName.split('.');
        const dest = `tts${this.currentFileNum++}.${parts.pop()}`;

        if (this.currentFileNum > 10) {
            this.currentFileNum = 0;
        }

        const id = `/TTS/${this.namespace}/${dest}`;

        // Upload this file to objects DB
        try {
            const data = fs.readFileSync(fileName);

            await this.writeFileAsync(this.name, id, data);
            const obj = await this.getForeignObjectAsync(this.config.webServer);

            if (obj?.native && this.backend) {
                // The web adapter reads the first path segment as the name of the file storage,
                // like for the cover and the control page. It has no "/files/" route (#187).
                const url = `http${obj.native.secure ? 's' : ''}://${this.backend.localEndpoint}:${
                    obj.native.port as number
                }/${this.name}${id}`;

                this.playOnAllPlayers(url, sonosIp, volume);
            }
        } catch (e: any) {
            this.log.error(`Cannot play ${fileName}: ${e.message || e}`);
        }
    }

    /**
     * Execute a callback for one specific player or for all players
     *
     * @param sonosIp IP address (with underscores) of one player or undefined for all players
     * @param callback function, that will be called for every matching player
     */
    private forEachPlayer(sonosIp: string | undefined, callback: (player: SonosDevice) => void): void {
        if (!this.backend) {
            return;
        }

        for (const player of this.backend.devices) {
            if (sonosIp && player.channel !== sonosIp) {
                continue;
            }

            callback(player);
        }
    }

    /**
     * Play an URI on all players or on one specific player
     *
     * @param uri URI of the file to play
     * @param sonosIp IP address (with underscores) of one player or undefined for all players
     * @param volume volume to play with
     */
    private playOnAllPlayers(uri: string, sonosIp: string | undefined, volume: string | null): void {
        this.forEachPlayer(sonosIp, player => this.setTimeout(() => this.playOnSonos(uri, player.uuid, volume), 100));
    }

    /**
     * Stop the running announcement on all players or on one specific player
     *
     * @param sonosIp IP address (with underscores) of one player or undefined for all players
     */
    private stopTTS(sonosIp: string | undefined): void {
        this.forEachPlayer(sonosIp, player => this.tts[player.uuid]?.immediatelyStopTTS());
    }

    private playOnSonos(
        uri: string,
        sonosUuid: string,
        volume: number | string | null,
        done?: (error?: string) => void,
    ): void {
        const player = this.backend?.getDeviceByUuid(sonosUuid);

        if (!player) {
            done?.('the speaker is not reachable');
            return;
        }

        this.tts[player.uuid] ||= new TTS(this, player);
        this.tts[player.uuid].add(uri, volume, done);
    }

    //////////////////
    // Group management

    private getPlayerByName(name: string): SonosDevice | undefined {
        return this.backend?.devices.find(
            player =>
                player.roomName === name || player.channel === name || player.channel === name || player.uuid === name,
        );
    }

    private addToGroup(playerNameToAdd: string, coordinator: SonosDevice | string): Promise<unknown> {
        const coordinatorPlayer = typeof coordinator === 'string' ? this.getPlayerByName(coordinator) : coordinator;
        const playerToAdd = this.getPlayerByName(playerNameToAdd);

        if (!coordinatorPlayer || !playerToAdd) {
            return Promise.reject(new Error(`Cannot add "${playerNameToAdd}" to group: player not found`));
        }

        return playerToAdd.setTransportUri(`x-rincon:${coordinatorPlayer.uuid}`);
    }

    private removeFromGroup(leavingName: string, coordinator: SonosDevice | string): Promise<unknown> {
        const coordinatorPlayer = typeof coordinator === 'string' ? this.getPlayerByName(coordinator) : coordinator;
        const leavingPlayer = this.getPlayerByName(leavingName);

        if (!leavingPlayer) {
            return Promise.reject(new Error(`Player "${leavingName}" not found`));
        }
        if (!coordinatorPlayer) {
            return Promise.reject(new Error(`Cannot remove "${leavingName}" from group: player not found`));
        }

        return removeFromGroup(leavingPlayer, coordinatorPlayer, text => this.log.warn(text));
    }

    // State of sonos device was changed
    private async takeSonosState(ip: string, sonosState: SonosDeviceState): Promise<void> {
        await this.setAlive(ip, true);

        const player = this.backend?.getDeviceByUuid(this.channels[ip].uuid);

        if (!player) {
            this.log.debug(`Cannot find player for ${ip}`);
            return;
        }

        const ps = getPlaybackState(sonosState.playbackState);
        const playMode = sonosState.playMode;

        this.log.debug(`>  playbackState: ${sonosState.playbackState} - ${sonosState.currentTrack?.title || ''}`);

        const stableState = !ps.transitioning;

        // Before the elapsed timer below, which depends on the duration of the current track (#497).
        // The timer must not wait for the cover: a pause could be processed meanwhile.
        this.channels[ip].elapsed = sonosState.elapsedTime;
        this.channels[ip].duration = sonosState.currentTrack.duration;

        // If some stable state
        if (stableState) {
            await this.setState({ device: 'root', channel: ip, state: 'state_simple' }, { val: ps.playing, ack: true });
            await this.setState(
                { device: 'root', channel: ip, state: 'state' },
                { val: ps.paused ? 'pause' : ps.playing ? 'play' : 'stop', ack: true },
            );

            // if duration is 0 (type is radio):
            // - no changes expected and a state update is not necessary!
            // - division by 0
            // A slave gets its elapsed time from the coordinator's tick, so only the
            // coordinator (or a standalone player) needs a timer.
            if (ps.playing && this.channels[ip].duration > 0 && !this.isGroupSlave(ip)) {
                if (!this.channels[ip].elapsedTimer && !this.unloading) {
                    this.channels[ip].elapsedTimer = this.setInterval(
                        () => this.updateElapsed(ip),
                        this.config.elapsedInterval,
                    );
                }
            } else {
                this.stopElapsedTimer(ip);
            }
        }

        // [hraab]
        // type: radio|track|line_in
        // when radio:
        //   radioShowMetaData (current show, contains an id separated by comma)
        //   streamInfo (kind of currently played title and artist info)
        //   title (== station)
        //
        // Still work to do:
        // - Tracks w/o Album name keeps album name from previous track or some random album.
        //   Don't know if this is already wrong from SONOS API.

        this.backend?.music.learnSerial(player.transportUri);
        this.backend?.music.learnSerial(sonosState.currentTrack?.uri || '');

        const meta = typeof player.transportUriMetadata === 'string' ? player.transportUriMetadata : '';
        let playing = this.playbackDisplay(sonosState, meta);
        if (isTvStreamUri(sonosState.currentTrack.uri)) {
            const format = await this.resolveTvFormat(player, sonosState.currentTrack, meta);
            playing = { ...playing, artist: format };
            this.startTvFormatWatch(ip);
        } else {
            this.stopTvFormatWatch(ip);
            delete this.lastTvFormat[player.uuid];
            delete this.lastTvFormatFetch[player.uuid];
            delete this.lastTvFormatWritten[ip];
        }

        await this.setState({ device: 'root', channel: ip, state: 'current_type' }, { val: playing.type, ack: true });
        await this.setState(
            { device: 'root', channel: ip, state: 'current_station' },
            { val: playing.station, ack: true },
        );
        await this.setState({ device: 'root', channel: ip, state: 'current_title' }, { val: playing.title, ack: true });
        await this.setState({ device: 'root', channel: ip, state: 'current_album' }, { val: playing.album, ack: true });
        await this.setState(
            { device: 'root', channel: ip, state: 'current_artist' },
            { val: playing.artist, ack: true },
        );

        // elapsed time
        await this.setState(
            { device: 'root', channel: ip, state: 'current_duration' },
            { val: sonosState.currentTrack.duration, ack: true },
        );
        await this.setState(
            { device: 'root', channel: ip, state: 'current_duration_s' },
            { val: toFormattedTime(sonosState.currentTrack.duration), ack: true },
        );

        // Track number
        await this.setState(
            { device: 'root', channel: ip, state: 'current_track_number' },
            { val: sonosState.trackNo, ack: true },
        );

        // Update html-queue: highlight current track
        if (player.channel) {
            await this.updateHtmlQueue(player.channel, sonosState.trackNo);
        }

        const tvCover = isTvStreamUri(sonosState.currentTrack.uri);
        // A track without a cover of its own shows the one of what was started - the logo of the
        // station or the art Alexa sends along with Amazon Music and Sonos Radio (#64)
        const albumArt = sonosState.currentTrack.albumArtUri || albumArtFromDidl(meta);
        const coverKey = tvCover ? 'tv' : albumArt;
        if (this.lastCover[ip] !== coverKey) {
            if (tvCover) {
                await this.syncCoverFileToStorage(TV_IMAGE, ip);
            } else {
                await this.updateCover(ip, albumArt);
            }
            this.lastCover[ip] = coverKey || null;
        }

        // only if duration !== 0, see above
        if (this.channels[ip].duration > 0) {
            await this.setState(
                { device: 'root', channel: ip, state: 'current_elapsed' },
                { val: sonosState.elapsedTime, ack: true },
            );
            await this.setState(
                { device: 'root', channel: ip, state: 'seek' },
                {
                    val: Math.round((this.channels[ip].elapsed / this.channels[ip].duration) * 1000) / 10,
                    ack: true,
                },
            );
            await this.setState(
                { device: 'root', channel: ip, state: 'current_elapsed_s' },
                { val: sonosState.elapsedTimeFormatted, ack: true },
            );
        }

        await this.setState({ device: 'root', channel: ip, state: 'volume' }, { val: sonosState.volume, ack: true });
        await this.setState(
            { device: 'root', channel: ip, state: 'night_mode' },
            { val: Boolean(sonosState.equalizer?.nightMode), ack: true },
        );
        await this.setState(
            { device: 'root', channel: ip, state: 'speech_enhancement' },
            { val: Boolean(sonosState.equalizer?.speechEnhancement), ack: true },
        );

        if (sonosState.groupState) {
            await this.setState(
                { device: 'root', channel: ip, state: 'muted' },
                { val: sonosState.groupState.mute, ack: true },
            );
        }

        if (playMode) {
            await this.setState(
                { device: 'root', channel: ip, state: 'shuffle' },
                { val: playMode.shuffle, ack: true },
            );
            await this.setState(
                { device: 'root', channel: ip, state: 'repeat' },
                { val: playMode.repeat === 'all' ? 1 : playMode.repeat === 'one' ? 2 : 0, ack: true },
            );
            await this.setState(
                { device: 'root', channel: ip, state: 'crossfade' },
                { val: playMode.crossfade, ack: true },
            );
        }

        const tts = this.tts[player.uuid];

        if (tts) {
            if (stableState && (ps.paused || ps.stopped)) {
                tts.playingEnded();
            } else if (ps.playing) {
                tts.playingStarted();
            }
        }

        const coverState = await this.getStateAsync(`root.${ip}.current_cover`);
        const coverUrl = String(coverState?.val || '');
        const isCoordinator = !player.coordinator || player.coordinator.uuid === player.uuid;

        if (!tts && (isCoordinator || !isGroupingUri(sonosState.currentTrack.uri))) {
            await this.appendRecentTrack(ip, sonosState, coverUrl);
        }

        if (isCoordinator && !tts) {
            await this.copyPlaybackToGroupMembers(ip, sonosState, ps, coverUrl, playing);
        }
    }

    private playbackDisplay(
        sonosState: SonosDeviceState,
        metadata?: string,
    ): {
        type: number;
        title: string;
        artist: string;
        album: string;
        station: string;
    } {
        const track = sonosState.currentTrack;
        const display = nowPlayingLabels(track, { tv: 'TV', tvHdmi: 'HDMI', lineIn: 'Line-In' }, { metadata });
        const uri = track.uri;
        const tv = isTvStreamUri(uri);
        const lineIn = isLineInStreamUri(uri) || track.type === 'line_in';

        if (track.type === 'radio' && !tv && !lineIn) {
            return {
                type: 1,
                title: display.title,
                artist: display.artist,
                album: display.album,
                station: track.stationName || display.station,
            };
        }
        if (tv || lineIn) {
            return { type: 2, ...display };
        }
        return { type: 0, title: display.title, artist: display.artist, album: display.album, station: '' };
    }

    private startTvFormatWatch(ip: string): void {
        const channel = this.channels[ip];
        if (!channel || channel.tvFormatTimer || this.unloading) {
            return;
        }
        channel.tvFormatTimer = this.setInterval(() => {
            void this.refreshTvFormat(ip);
        }, TV_FORMAT_POLL_MS);
    }

    private stopTvFormatWatch(ip: string): void {
        const channel = this.channels[ip];
        if (channel?.tvFormatTimer) {
            this.clearInterval(channel.tvFormatTimer);
            channel.tvFormatTimer = null;
        }
    }

    private async refreshTvFormat(ip: string): Promise<void> {
        const channel = this.channels[ip];
        const player = channel?.player || (channel?.uuid ? this.backend?.getDeviceByUuid(channel.uuid) : undefined);
        const uri = player ? player.transportUri : '';
        if (!player || !isTvStreamUri(uri)) {
            this.stopTvFormatWatch(ip);
            return;
        }

        const meta = typeof player.transportUriMetadata === 'string' ? player.transportUriMetadata : '';
        const format = await this.resolveTvFormat(player, player.state?.currentTrack || {}, meta);
        if (this.lastTvFormatWritten[ip] === format) {
            return;
        }
        this.lastTvFormatWritten[ip] = format;

        await this.setState({ device: 'root', channel: ip, state: 'current_artist' }, { val: format, ack: true });
        for (const memberIp of this.getGroupMemberIps(ip)) {
            if (memberIp === ip || !this.channels[memberIp]) {
                continue;
            }
            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_artist' },
                { val: format, ack: true },
            );
        }
    }

    private async resolveTvFormat(
        player: SonosDevice,
        track: { title?: string; artist?: string },
        metadata: string,
    ): Promise<string> {
        const now = Date.now();
        if (
            (this.lastTvFormatFetch[player.uuid] || 0) + TV_FORMAT_CACHE_MS > now &&
            Object.prototype.hasOwnProperty.call(this.lastTvFormat, player.uuid)
        ) {
            return this.lastTvFormat[player.uuid];
        }
        this.lastTvFormatFetch[player.uuid] = now;

        // What the track and the transport metadata already say, before asking the speaker
        const fromEvent =
            tvAudioFormat(track.title) || tvAudioFormat(streamContentFromDidl(metadata)) || tvAudioFormat(track.artist);

        try {
            const format = (await player.tvAudioFormat()) || fromEvent;
            this.lastTvFormat[player.uuid] = format || '';
            return format || '';
        } catch (err) {
            this.log.debug(`TV audio format: ${err}`);
            return fromEvent || this.lastTvFormat[player.uuid] || '';
        }
    }

    private recentKey(sonosState: SonosDeviceState, metadata?: string): string {
        const playing = this.playbackDisplay(sonosState, metadata);
        return `${playing.title}|${playing.artist}|${playing.album}`;
    }

    private async appendRecentTrack(ip: string, sonosState: SonosDeviceState, coverUrl: string): Promise<void> {
        const playing = this.playbackDisplay(sonosState);
        const title = playing.title.trim();
        if (!title || !this.channels[ip] || isGroupingUri(sonosState.currentTrack.uri)) {
            return;
        }

        const key = this.recentKey(sonosState);
        if (this.lastHistoryKey[ip] === key) {
            return;
        }
        this.lastHistoryKey[ip] = key;

        let list: RecentTrack[] = [];
        const current = await this.getStateAsync(`root.${ip}.recent_tracks`);
        if (Array.isArray(current?.val)) {
            list = current.val as RecentTrack[];
        } else if (current?.val) {
            try {
                const parsed = JSON.parse(String(current.val));
                if (Array.isArray(parsed)) {
                    list = parsed;
                }
            } catch {
                list = [];
            }
        }

        const entry: RecentTrack = {
            title,
            artist: playing.artist,
            album: playing.album,
            station: playing.station,
            cover: coverUrl,
            uri: sonosState.currentTrack.uri || '',
            ts: Date.now(),
        };

        [entry, ...list].forEach(item => this.backend?.music.learnSerial(item.uri || ''));

        list = [entry, ...list.filter(item => `${item.title}|${item.artist}|${item.album}` !== key)].slice(
            0,
            RECENT_TRACKS_MAX,
        );

        await this.setState(
            { device: 'root', channel: ip, state: 'recent_tracks' },
            { val: JSON.stringify(list), ack: true },
        );
    }

    private async copyPlaybackToGroupMembers(
        coordinatorIp: string,
        sonosState: SonosDeviceState,
        ps: PlaybackState,
        coverUrl: string,
        display?: {
            type: number;
            title: string;
            artist: string;
            album: string;
            station: string;
        },
    ): Promise<void> {
        const membersState = await this.getStateAsync(`root.${coordinatorIp}.membersChannels`);
        const members = String(membersState?.val || '')
            .split(',')
            .map(item => item.trim())
            .filter(Boolean);

        if (members.length < 2) {
            return;
        }

        const queue = await this.getStateAsync(`root.${coordinatorIp}.queue`);
        const queueArray = await this.getStateAsync(`root.${coordinatorIp}.queue_array`);
        const queueHtml = await this.getStateAsync(`root.${coordinatorIp}.queue_html`);
        const playMode = sonosState.playMode;
        const playing = display || this.playbackDisplay(sonosState);

        for (const memberIp of members) {
            if (!memberIp || memberIp === coordinatorIp || !this.channels[memberIp]) {
                continue;
            }

            if (!ps.transitioning) {
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'state_simple' },
                    { val: ps.playing, ack: true },
                );
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'state' },
                    { val: ps.paused ? 'pause' : ps.playing ? 'play' : 'stop', ack: true },
                );
            }

            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_type' },
                { val: playing.type, ack: true },
            );
            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_station' },
                { val: playing.station, ack: true },
            );
            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_title' },
                { val: playing.title, ack: true },
            );
            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_album' },
                { val: playing.album, ack: true },
            );
            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_artist' },
                { val: playing.artist, ack: true },
            );
            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_duration' },
                { val: sonosState.currentTrack.duration, ack: true },
            );
            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_duration_s' },
                { val: toFormattedTime(sonosState.currentTrack.duration), ack: true },
            );
            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_track_number' },
                { val: sonosState.trackNo, ack: true },
            );
            await this.setState(
                { device: 'root', channel: memberIp, state: 'current_cover' },
                { val: coverUrl, ack: true },
            );

            this.channels[memberIp].elapsed = sonosState.elapsedTime;
            this.channels[memberIp].duration = sonosState.currentTrack.duration;

            if (sonosState.currentTrack.duration > 0) {
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'current_elapsed' },
                    { val: sonosState.elapsedTime, ack: true },
                );
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'seek' },
                    {
                        val: Math.round((sonosState.elapsedTime / sonosState.currentTrack.duration) * 1000) / 10,
                        ack: true,
                    },
                );
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'current_elapsed_s' },
                    { val: sonosState.elapsedTimeFormatted, ack: true },
                );
            }

            if (playMode) {
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'shuffle' },
                    { val: playMode.shuffle, ack: true },
                );
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'repeat' },
                    { val: playMode.repeat === 'all' ? 1 : playMode.repeat === 'one' ? 2 : 0, ack: true },
                );
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'crossfade' },
                    { val: playMode.crossfade, ack: true },
                );
            }

            if (queue?.val !== undefined && queue.val !== null) {
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'queue' },
                    { val: queue.val, ack: true },
                );
            }
            if (queueArray?.val !== undefined && queueArray.val !== null) {
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'queue_array' },
                    { val: queueArray.val, ack: true },
                );
            }
            if (queueHtml?.val !== undefined && queueHtml.val !== null) {
                await this.setState(
                    { device: 'root', channel: memberIp, state: 'queue_html' },
                    { val: queueHtml.val, ack: true },
                );
            }

            await this.appendRecentTrack(memberIp, sonosState, coverUrl);
        }
    }

    /** After grouping changes, copy the master's now-playing onto members */
    private async syncGroupPlayback(coordinatorIp: string): Promise<void> {
        const uuid = this.channels[coordinatorIp]?.uuid;
        const player = uuid ? this.backend?.getDeviceByUuid(uuid) : undefined;
        if (!player || this.tts[player.uuid] || !player.state?.currentTrack) {
            return;
        }

        const coverState = await this.getStateAsync(`root.${coordinatorIp}.current_cover`);
        await this.copyPlaybackToGroupMembers(
            coordinatorIp,
            player.state,
            getPlaybackState(player.state.playbackState),
            String(coverState?.val || ''),
        );
    }

    private isGermanUi(): boolean {
        const lang = (this as unknown as { language?: string }).language;
        return String(lang || '')
            .toLowerCase()
            .startsWith('de');
    }

    private musicServiceInfo(name: string): { id?: number; type?: number } | undefined {
        const services = this.backend?.musicServices || {};
        const key = Object.keys(services).find(item => item.toLowerCase() === name.toLowerCase());
        if (key) {
            return services[key];
        }
        if (name.toLowerCase() === 'spotify') {
            return { id: 9, type: 2311 };
        }
        return undefined;
    }

    /** Where the music service tokens are kept; both backends use the same file */
    private getTokenFile(): string {
        let dir = path.join(os.tmpdir(), this.namespace);
        try {
            dir = utils.getAbsoluteInstanceDataDir(this);
        } catch {
            // unit tests / missing controller paths
        }
        return path.join(dir, 'smapi-tokens.json');
    }

    /**
     * Service catalog via SMAPI where the service offers one. Everything else is
     * listed from what the household already knows: saved Sonos favorites,
     * playlists and the recently played tracks of that room.
     */
    private async listServiceLibrary(
        player: SonosDevice,
        serviceName: string,
        german: boolean,
        query = '',
    ): Promise<MediaBrowseResult> {
        const items: MediaBrowseItem[] = [];
        let loginUrl: string | undefined;
        let loginHint: string | undefined;
        const info = this.musicServiceInfo(serviceName);
        const term = query.trim().toLowerCase();
        const blobOf = (item: { title?: string; uri?: string; albumArtUri?: string; metadata?: string }): string =>
            [item.title, item.uri, item.albumArtUri, item.metadata].filter(Boolean).join('\n');
        const matchesQuery = (item: { title?: string; artist?: string; album?: string }): boolean => {
            if (!term) {
                return true;
            }
            return [item.title, item.artist, item.album].some(part =>
                String(part || '')
                    .toLowerCase()
                    .includes(term),
            );
        };

        try {
            const smapi = await this.backend!.music.browse(serviceName, 'root', german);
            items.push(...smapi.items.filter(matchesQuery));
            loginUrl = smapi.loginUrl;
            loginHint = smapi.loginHint;
        } catch (err) {
            this.log.warn(`SMAPI browse ${serviceName}: ${err}`);
        }

        try {
            const favorites = (await this.backend?.getFavorites()) || [];
            for (const fav of favorites) {
                if (!fav.title || !matchesMusicService(blobOf(fav), serviceName, info) || !matchesQuery(fav)) {
                    continue;
                }
                items.push({
                    id: `favorite:${fav.title}`,
                    title: fav.title,
                    uri: fav.uri || '',
                    metadata: fav.metadata || '',
                    artist: german ? 'Favorit' : 'Favorite',
                    album: serviceName,
                    cover: fav.albumArtUri || '',
                    folder: false,
                    favorite: fav.title,
                });
            }
        } catch (err) {
            this.log.warn(`Cannot list ${serviceName} favorites: ${err}`);
        }

        try {
            if (this.backend?.getPlaylists) {
                const playlists = await this.backend.getPlaylists();
                for (const playlist of playlists) {
                    if (
                        !playlist.title ||
                        !matchesMusicService(blobOf(playlist), serviceName, info) ||
                        !matchesQuery(playlist)
                    ) {
                        continue;
                    }
                    items.push({
                        id: `playlist:${playlist.title}`,
                        title: playlist.title,
                        uri: playlist.uri || '',
                        metadata: playlist.metadata || '',
                        artist: 'Playlist',
                        album: serviceName,
                        cover: playlist.albumArtUri || '',
                        folder: false,
                        playlist: playlist.title,
                    });
                }
            }
        } catch (err) {
            this.log.warn(`Cannot list ${serviceName} playlists: ${err}`);
        }

        try {
            const recents = await this.loadRecentTracks(player.channel || player.channel);
            for (const recent of recents) {
                if (!recent.title || isGroupingUri(recent.uri)) {
                    continue;
                }
                if (!matchesMusicService(blobOf(recent), serviceName, info) || !matchesQuery(recent)) {
                    continue;
                }
                items.push({
                    id: `recent:${recent.uri || recent.title}`,
                    title: recent.title,
                    uri: recent.uri || '',
                    metadata: '',
                    artist: recent.artist || (german ? 'Zuletzt' : 'Recent'),
                    album: recent.album || serviceName,
                    cover: recent.cover || '',
                    folder: false,
                });
            }
        } catch (err) {
            this.log.warn(`Cannot list ${serviceName} recent tracks: ${err}`);
        }

        if (term) {
            loginUrl = undefined;
            loginHint = undefined;
        }

        if (!items.length) {
            const emptyTitle = term
                ? german
                    ? `Keine Treffer für „${query.trim()}“ in Favoriten, Playlists oder Zuletzt gehört.`
                    : `No matches for “${query.trim()}” in favorites, playlists or recently played.`
                : german
                  ? `${serviceName} ist als Quelle verfügbar. In der Sonos-App suchen und Favoriten oder Playlists speichern.`
                  : `${serviceName} is available as a source. Search in the Sonos app and save favorites or playlists.`;
            items.push(mediaItem({ id: '', title: emptyTitle }));
        }

        return {
            id: `service:${serviceName}`,
            title: serviceName,
            items,
            serviceName,
            searchable: true,
            loginUrl,
            loginHint,
        };
    }

    private async loadRecentTracks(ip: string | null | undefined): Promise<RecentTrack[]> {
        if (!ip) {
            return [];
        }
        const current = await this.getStateAsync(`root.${ip}.recent_tracks`);
        if (Array.isArray(current?.val)) {
            return current.val as RecentTrack[];
        }
        if (current?.val) {
            try {
                const parsed = JSON.parse(String(current.val));
                if (Array.isArray(parsed)) {
                    return parsed as RecentTrack[];
                }
            } catch {
                return [];
            }
        }
        return [];
    }

    private async handleMediaBrowse(
        player: SonosDevice,
        ip: string,
        objectId: string,
        sourcePlayer?: SonosDevice,
    ): Promise<void> {
        const id = objectId.trim() || 'root';
        const german = this.isGermanUi();
        const labels = {
            radio: 'TuneIn Radio',
            library: german ? 'Mediathek' : 'Music library',
            shares: german ? 'Netzlaufwerke' : 'Network shares',
            lineIn: 'Line-In',
            tv: 'TV',
            tvHdmi: 'HDMI',
        };

        let result: MediaBrowseResult;

        if (id === 'root') {
            // The TV entry belongs to the room the user selected, not to the group
            // coordinator, and only soundbars/amps have that input at all.
            const tvPlayer = sourcePlayer || player;
            let homeTheater = false;
            try {
                homeTheater = await tvPlayer.hasTvInput();
            } catch (err) {
                this.log.debug(`Cannot probe HDMI input of ${tvPlayer.roomName}: ${err}`);
            }
            result = getMediaRoot(this.backend?.musicServices, labels, tvPlayer.uuid, { homeTheater });
            result.title = german ? 'Quellen' : 'Sources';
        } else if (id.startsWith('smapi-search:')) {
            const rest = id.slice('smapi-search:'.length);
            const colon = rest.indexOf(':');
            const name = decodeURIComponent(colon === -1 ? rest : rest.slice(0, colon));
            const term = decodeURIComponent(colon === -1 ? '' : rest.slice(colon + 1));
            try {
                if (await this.backend!.music.hasCatalog(name)) {
                    const smapi = await this.backend!.music.search(name, term, german);
                    result = {
                        id,
                        title: term || name,
                        items: smapi.items,
                        serviceName: name,
                        searchable: true,
                        loginUrl: smapi.loginUrl,
                        loginHint: smapi.loginHint,
                    };
                } else {
                    result = await this.listServiceLibrary(player, name, german, term);
                    result.id = id;
                    result.title = term || name;
                }
            } catch (err) {
                this.log.warn(`SMAPI search ${name}: ${err}`);
                result = { id, title: name, items: [], serviceName: name, searchable: true };
            }
        } else if (id.startsWith('smapi-auth:')) {
            const name = decodeURIComponent(id.slice('smapi-auth:'.length));
            const ok = await this.backend!.music.completeLogin(name);
            if (ok) {
                result = await this.listServiceLibrary(player, name, german);
                result.id = encodeSmapiId(name, 'root');
            } else {
                result = {
                    id,
                    title: name,
                    items: [
                        mediaItem({
                            id: '',
                            title: german
                                ? 'Anmeldung noch nicht fertig. Seite im Browser abschließen und erneut tippen.'
                                : 'Sign-in is not finished yet. Complete it in the browser, then tap again.',
                        }),
                    ],
                    serviceName: name,
                    searchable: true,
                };
            }
        } else if (id.startsWith('smapi:')) {
            const parsed = parseSmapiId(id);
            if (!parsed) {
                result = { id, title: id, items: [] };
            } else {
                try {
                    const smapi = await this.backend!.music.browse(parsed.serviceName, parsed.itemId, german);
                    result = {
                        id,
                        title: parsed.serviceName,
                        items: smapi.items,
                        serviceName: parsed.serviceName,
                        searchable: true,
                        loginUrl: smapi.loginUrl,
                        loginHint: smapi.loginHint,
                    };
                } catch (err) {
                    this.log.warn(`SMAPI browse ${parsed.serviceName}: ${err}`);
                    result = {
                        id,
                        title: parsed.serviceName,
                        items: [],
                        serviceName: parsed.serviceName,
                        searchable: true,
                    };
                }
            }
        } else if (id.startsWith('service:')) {
            const name = id.slice('service:'.length);
            result = await this.listServiceLibrary(player, name, german);
        } else {
            try {
                result = { id, title: id, items: await player.browse(id) };
            } catch (err: any) {
                this.log.warn(`Cannot browse media ${id}: ${err.message || err}`);
                result = { id, title: id, items: [] };
            }
        }

        await this.setState(
            { device: 'root', channel: ip, state: 'media_browse_result' },
            { val: JSON.stringify(result), ack: true },
        );
    }

    /** Radio/SMAPI need Play after SetAVTransportURI. HDMI and line-in start on set and reject Play with HTTP 500. */
    private async startAvTransport(player: SonosDevice, uri: string, metadata = ''): Promise<void> {
        await player.setTransportUri(uri, metadata);
        if (isTvStreamUri(uri) || isLineInStreamUri(uri)) {
            return;
        }
        await player.play();
    }

    /** Switch the soundbar itself to HDMI. Play is not a valid AVTransport action for TV. */
    private async playTvInput(ht: SonosDevice): Promise<void> {
        const uri = tvStreamUri(ht.uuid);
        if (ht.transportUri === uri) {
            this.log.debug(`TV HDMI already selected on ${ht.roomName}`);
            return;
        }
        if (!(await ht.hasTvInput())) {
            this.log.warn(`${ht.roomName} has no HDMI/optical input - TV cannot be selected there`);
            return;
        }
        if (ht.isGroupMember) {
            await ht.leaveGroup();
        }
        await ht.setTransportUri(uri);
    }

    private async handleMediaPlay(player: SonosDevice, raw: string, sourcePlayer?: SonosDevice): Promise<void> {
        let uri = '';
        let metadata = '';
        const text = raw.trim();
        if (!text) {
            return;
        }

        if (text.startsWith('{')) {
            try {
                const parsed = JSON.parse(text) as {
                    uri?: string;
                    metadata?: string;
                    favorite?: string;
                    playlist?: string;
                    tv?: boolean;
                };
                if (parsed.favorite) {
                    await player.playFavorite(parsed.favorite);
                    return;
                }
                if (parsed.playlist) {
                    await player.playPlaylist(parsed.playlist);
                    return;
                }
                if (parsed.tv) {
                    await this.playTvInput(sourcePlayer || player);
                    return;
                }
                uri = String(parsed.uri || '').trim();
                metadata = String(parsed.metadata || '');
            } catch {
                uri = text;
            }
        } else {
            uri = text;
        }

        if (!uri || isGroupingUri(uri)) {
            return;
        }

        if (isTvStreamUri(uri)) {
            await this.playTvInput(sourcePlayer || player);
            return;
        }

        // URIs browsed before the account serial was known still carry sn=0
        uri = this.backend?.music.withKnownSerial(uri) || uri;

        if (isDirectPlayUri(uri)) {
            await this.startAvTransport(player, uri, metadata);
            return;
        }

        await player.clearQueue();
        await player.addToQueue(uri, metadata);
        await player.setTransportUri(`x-rincon-queue:${player.uuid}#0`);
        await player.play();
    }

    /** Players that currently share playback with this coordinator (includes itself) */
    private getGroupMemberIps(coordinatorIp: string): string[] {
        const channel = this.channels[coordinatorIp];
        const player = channel?.player || (channel?.uuid ? this.backend?.getDeviceByUuid(channel.uuid) : undefined);

        if (!player) {
            return [coordinatorIp];
        }

        const ips = player.groupMembers
            .map(member => member.channel)
            .filter((ip): ip is string => Boolean(ip) && Boolean(this.channels[ip!]));

        return ips.length ? ips : [coordinatorIp];
    }

    /** True if the player belongs to a group and is not the coordinator of it */
    private isGroupSlave(ip: string): boolean {
        const channel = this.channels[ip];
        const player = channel?.player || (channel?.uuid ? this.backend?.getDeviceByUuid(channel.uuid) : undefined);
        return Boolean(player && player.isGroupMember);
    }

    private stopElapsedTimer(ip: string): void {
        const channel = this.channels[ip];
        if (channel?.elapsedTimer) {
            this.clearInterval(channel.elapsedTimer);
            channel.elapsedTimer = null;
        }
    }

    /** Update the elapsed time while playing */
    private updateElapsed(ip: string): void {
        const channel = this.channels[ip];

        if (!channel || channel.duration <= 0) {
            return;
        }

        // Slaves are fed by the coordinator's tick below. Without this every member of
        // a group would run its own timer and write to all members, so the number of
        // state writes per interval would grow with the square of the group size.
        if (this.isGroupSlave(ip)) {
            this.stopElapsedTimer(ip);
            return;
        }

        channel.elapsed += this.config.elapsedInterval / 1000;

        if (channel.elapsed > channel.duration) {
            channel.elapsed = channel.duration;
        }

        const seek = Math.round((channel.elapsed / channel.duration) * 1000) / 10;
        const elapsedS = toFormattedTime(channel.elapsed);

        for (const memberIp of this.getGroupMemberIps(ip)) {
            const member = this.channels[memberIp];
            if (!member) {
                continue;
            }
            member.elapsed = channel.elapsed;
            member.duration = channel.duration;
            void this.setState({ device: 'root', channel: memberIp, state: 'seek' }, { val: seek, ack: true });
            void this.setState(
                { device: 'root', channel: memberIp, state: 'current_elapsed' },
                { val: channel.elapsed, ack: true },
            );
            void this.setState(
                { device: 'root', channel: memberIp, state: 'current_elapsed_s' },
                { val: elapsedS, ack: true },
            );
        }
    }

    /**
     * Read the cover of the current track and store it in the ioBroker storage
     *
     * @param ip IP address (with underscores) of the player
     * @param albumArtUri URI of the cover on the sonos device
     */
    private async updateCover(ip: string, albumArtUri?: string): Promise<void> {
        let filePath = DEFAULT_IMAGE;

        if (albumArtUri) {
            // The hash is only a file name, but code scanning rates md5 as weak - SHA-256 costs nothing here
            filePath = this.cacheDir + crypto.createHash('sha256').update(albumArtUri).digest('hex');
        }

        if (fs.existsSync(filePath)) {
            this.log.debug('Cover exists. Try reading from fs');
            if (albumArtUri) {
                // keep it in the cache, see cleanCoverCache(); without a URI it is the default image
                touchCoverFile(filePath);
            }
            await this.syncCoverFileToStorage(filePath, ip);
            return;
        }

        this.log.debug('Cover file does not exist. Fetching via HTTP');

        const player = this.backend?.getDeviceByUuid(this.channels[ip].uuid);
        const hostname = player ? player.ip : null;

        if (!hostname || !albumArtUri) {
            return;
        }

        // sonos-discovery delivers the path on the speaker (`/getaa?...`), @svrooij/sonos an absolute URL
        // (`http://<ip>:1400/getaa?...`), and a music service may point to its own server. Resolving
        // against the speaker handles all of them - used as `path`, an absolute URL fails.
        let url: URL;
        try {
            url = new URL(albumArtUri, `http://${hostname}:1400`);
        } catch (e: any) {
            this.log.warn(`Invalid cover URI "${albumArtUri}": ${e.message}`);
            await this.syncCoverFileToStorage(DEFAULT_IMAGE, ip);
            return;
        }

        // Exactly one outcome per request: the cover, or - on any failure - the default image
        let done = false;
        const finish = (data: Buffer | null, reason?: string): void => {
            if (done) {
                return;
            }
            done = true;
            if (!data) {
                // No image (404, an audio file, ...): show the default image, not the cover of the last track.
                // Nothing is cached, so the next time the track plays the cover is tried again.
                if (reason) {
                    this.log.debug(`No cover from ${url.href}: ${reason}`);
                }
                void this.syncCoverFileToStorage(DEFAULT_IMAGE, ip);
                return;
            }
            try {
                // Only a complete image goes into the cache - before, an aborted download stayed there for good
                fs.writeFileSync(filePath, data);
            } catch (e: any) {
                this.log.warn(`Cannot cache the cover: ${e.message}`);
            }
            void this.syncCoverFileToStorage(fs.existsSync(filePath) ? filePath : DEFAULT_IMAGE, ip);
        };

        const onResponse = (res: http.IncomingMessage): void => {
            this.log.debug(`HTTP status code ${res.statusCode}`);

            if (res.statusCode !== 200) {
                res.resume();
                finish(null, `HTTP status ${res.statusCode}`);
                return;
            }
            const length = Number(res.headers['content-length']);
            if (length > COVER_MAX_SIZE) {
                res.destroy();
                finish(null, `${length} bytes are no cover`);
                return;
            }

            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > COVER_MAX_SIZE) {
                    // An endless stream - a radio station answers its URL with the audio
                    res.destroy();
                    finish(null, `more than ${COVER_MAX_SIZE} bytes`);
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                const data = Buffer.concat(chunks);
                if (isImageData(data)) {
                    finish(data);
                } else {
                    finish(null, `not an image (${res.headers['content-type'] || 'no content type'})`);
                }
            });
            res.on('error', e => finish(null, e.message));
        };

        const request = url.protocol === 'https:' ? https.get(url, onResponse) : http.get(url, onResponse);
        request.setTimeout(COVER_TIMEOUT_MS, () => request.destroy(new Error('timeout')));
        request.on('error', e => {
            if (!done) {
                this.log.warn(`Cannot read the cover ${url.href}: ${e.message}`);
            }
            finish(null);
        });
    }

    /**
     * Synchronize the cover file to ioBroker storage
     *
     * @param filePath path to read file from file system
     * @param ip ip of the player
     */
    private async syncCoverFileToStorage(filePath: string, ip: string): Promise<void> {
        let fileData: Buffer | null = null;

        try {
            fileData = fs.readFileSync(filePath);
        } catch (e: any) {
            this.log.warn(`Cannot read file: ${e.message}`);
        }

        // If error or null length file, read standard cover file
        if (!fileData) {
            try {
                fileData = fs.readFileSync(DEFAULT_IMAGE);
            } catch (e: any) {
                this.log.warn(`Cannot read file: ${e.message}`);
            }
        }

        if (fileData) {
            const storagePath = `coverImage/${ip}.png`;
            await this.writeFileAsync(this.name, storagePath, fileData);
            // the file name is the same for every track, the query tells the covers apart (#204, #205)
            await this.setState(
                { device: 'root', channel: ip, state: 'current_cover' },
                { val: `/${this.name}/${storagePath}?v=${coverVersion(fileData)}`, ack: true },
            );
        }
    }

    /**
     * `iobroker upload sonos` replaces the whole file storage of the adapter, the covers included, but
     * `current_cover` still points there. A cover is only written again when the track changes, so a
     * speaker that is offline or idle would show a broken image. Put the default cover back instead.
     */
    private async restoreMissingCovers(): Promise<void> {
        const states = await this.getStatesAsync('root.*.current_cover');
        for (const id of Object.keys(states)) {
            const ip = id.split('.')[3];
            try {
                if (!(await this.fileExistsAsync(this.name, `coverImage/${ip}.png`))) {
                    this.log.debug(`Cover of ${ip} is missing in the storage, write the default cover`);
                    await this.syncCoverFileToStorage(DEFAULT_IMAGE, ip);
                }
            } catch (e: any) {
                this.log.warn(`Cannot check the cover of ${ip}: ${e.message}`);
            }
        }
    }

    private async takeSonosFavorites(ip: string, favorites: SonosMediaEntry[]): Promise<void> {
        let sFavorites = '';
        const aFavorites: string[] = [];
        const _hFavorites: string[] = [];

        _hFavorites.push('<table class="sonosFavoriteTable">');

        favorites.forEach((favorite, index) => {
            const title = favorite.title;

            if (title) {
                sFavorites += (sFavorites ? ', ' : '') + title;
                aFavorites.push(title);
                _hFavorites.push(
                    `<tr class="sonosFavoriteRow" onclick="vis.setValue('${this.namespace}.root.${ip}.favorites_set', '${title}')"><td class="sonosFavoriteNumber">${
                        index + 1
                    }</td><td class="sonosFavoriteCover"><img src="${
                        favorite.albumArtUri || ''
                    }"></td><td class="sonosFavoriteTitle">${title}</td></tr>`,
                );
            }
        });

        _hFavorites.push('</table>');

        await this.setState({ device: 'root', channel: ip, state: 'favorites_list' }, { val: sFavorites, ack: true });
        await this.setState(
            { device: 'root', channel: ip, state: 'favorites_list_array' },
            { val: JSON.stringify(aFavorites), ack: true },
        );
        await this.setState(
            { device: 'root', channel: ip, state: 'favorites_list_html' },
            { val: _hFavorites.join(''), ack: true },
        );
    }

    /** Read the favorites from sonos and write them to all known players */
    private async updateFavorites(): Promise<void> {
        if (!this.backend) {
            return;
        }

        const favorites = await this.backend.getFavorites();
        favorites.forEach(fav => this.backend?.music.learnSerial(fav.uri || ''));

        // Go through all players
        for (const player of this.backend.devices) {
            if (!player) {
                continue;
            }
            const ip = player.channel;

            if (ip && this.channels[ip]) {
                await this.takeSonosFavorites(ip, favorites);
            }
        }
    }

    private async takeSonosPlaylists(ip: string, playlists: SonosMediaEntry[]): Promise<void> {
        const names = playlists.map(item => item.title).filter((title): title is string => Boolean(title));

        await this.setState(
            { device: 'root', channel: ip, state: 'playlist_list' },
            { val: names.join(', '), ack: true },
        );
        await this.setState(
            { device: 'root', channel: ip, state: 'playlist_list_array' },
            { val: JSON.stringify(names), ack: true },
        );
    }

    /** Read Sonos playlists and write them to all known players */
    private async updatePlaylists(): Promise<void> {
        if (!this.backend?.getPlaylists) {
            return;
        }

        const playlists = await this.backend.getPlaylists();

        for (const player of this.backend.devices) {
            if (!player) {
                continue;
            }
            const ip = player.channel;

            if (ip && this.channels[ip]) {
                await this.takeSonosPlaylists(ip, playlists);
            }
        }
    }

    /** Refresh favorites and playlists; errors are logged and do not abort the other list */
    private async updateMediaLists(): Promise<void> {
        try {
            await this.updateFavorites();
        } catch (err) {
            this.log.error(`Cannot getFavorites: ${err}`);
        }
        try {
            await this.updatePlaylists();
            this.playlistsLoaded = true;
        } catch (err) {
            this.log.error(`Cannot getPlaylists: ${err}`);
        }
    }

    private async processSonosEvents(event: string, data: any): Promise<void> {
        if (!this.backend) {
            return;
        }

        if (event === 'topology-change') {
            await this.processTopologyChange(data);
        } else if (event === 'transport-state') {
            const ip = this.getIpOfPlayer(data.uuid);

            if (ip) {
                this.channels[ip].uuid = data.uuid;
                await this.takeSonosState(ip, data.state);
            }
        } else if (event === 'group-volume') {
            const source = this.backend.getDeviceByUuid(data.uuid);
            const masterUuid = (source && source.coordinator)?.uuid;

            for (const player of this.backend.devices) {
                const itemMaster = player.coordinator;
                if (masterUuid && itemMaster.uuid !== masterUuid) {
                    continue;
                }
                if (!masterUuid && player.roomName !== data.roomName) {
                    continue;
                }

                const ip = this.getIpOfPlayer(player.uuid);

                if (ip) {
                    this.channels[ip].uuid = player.uuid;
                    await this.setState(
                        { device: 'root', channel: ip, state: 'group_volume' },
                        { val: data.newVolume, ack: true },
                    );
                    this.log.debug(`group-volume: Volume for ${player.baseUrl}: ${data.newVolume}`);
                }
            }
        } else if (event === 'group-mute') {
            const player = this.backend.getDeviceByUuid(data.uuid);
            const ip = this.getIpOfPlayer(data.uuid);

            if (player && ip) {
                this.channels[ip].uuid = data.uuid;
                await this.setState({ device: 'root', channel: ip, state: 'muted' }, { val: data.newMute, ack: true });
                player.muted = data.newMute;
                this.log.debug(`mute: Mute for ${player.baseUrl}: ${data.newMute}`);
                await this.setState(
                    { device: 'root', channel: ip, state: 'group_muted' },
                    { val: player.groupState.mute, ack: true },
                );
                this.log.debug(`group_muted: groupMuted for ${player.baseUrl}: ${player.groupState.mute}`);
            }
        } else if (event === 'volume') {
            const player = this.backend.getDeviceByUuid(data.uuid);
            const ip = this.getIpOfPlayer(data.uuid);

            if (player && ip) {
                this.channels[ip].uuid = data.uuid;
                await this.setState(
                    { device: 'root', channel: ip, state: 'volume' },
                    { val: data.newVolume, ack: true },
                );
                player.volume = data.newVolume;
                this.log.debug(`volume: Volume for ${player.baseUrl}: ${data.newVolume}`);
            }
        } else if (event === 'treble' || event === 'bass') {
            // node-sonos-discovery is not emitting any events on treble/bass changes yet, so it is not
            // possible to get the externally set values, yet.
        } else if (event === 'mute') {
            const player = this.backend.getDeviceByUuid(data.uuid);
            const ip = this.getIpOfPlayer(data.uuid);

            if (player && ip) {
                this.channels[ip].uuid = data.uuid;
                await this.setState({ device: 'root', channel: ip, state: 'muted' }, { val: data.newMute, ack: true });
                player.muted = data.newMute;
                this.log.debug(`mute: Mute for ${player.baseUrl}: ${data.newMute}`);
            }
        } else if (event === 'favorites') {
            await this.updateMediaLists();
        } else if (event === 'queue') {
            const player = this.backend.getDeviceByUuid(data.uuid);
            const ip = this.getIpOfPlayer(data.uuid);

            if (player && ip) {
                this.channels[ip].uuid = data.uuid;
                await this.takeSonosQueue(ip, player, data.queue);
            }

            if (player) {
                await this.updateMediaLists();
            }
        } else {
            this.log.debug(`${event} ${typeof data === 'object' ? JSON.stringify(data) : data}`);
        }
    }

    private async processTopologyChange(data: SonosTopologyEvent): Promise<void> {
        // a single device announced itself - only mark it alive
        if (!data.groups) {
            const ip = data.uuid ? this.getIpOfPlayer(data.uuid) : null;

            if (ip) {
                this.channels[ip].uuid = data.uuid!;
                await this.setAlive(ip, true);
            }
            return;
        }

        // `alive` is not taken from the groups: they still list a speaker that has gone away for a
        // while, with @svrooij/sonos even for good. checkAlive() decides it.
        const coordinators: Record<string, string> = {};
        for (const group of data.groups) {
            const ip = this.getIpOfPlayer(group.uuid);

            if (ip) {
                this.channels[ip].uuid = group.uuid;
            }

            const members: string[] = [];
            const membersChannels: string[] = [];

            for (const groupMember of group.members) {
                const memberIp = this.getIpOfPlayer(groupMember.uuid);

                if (memberIp) {
                    this.channels[memberIp].uuid = groupMember.uuid;
                    membersChannels.push(memberIp);
                    if (ip) {
                        coordinators[memberIp] = ip;
                    }
                    await this.setState(
                        { device: 'root', channel: memberIp, state: 'coordinator' },
                        { val: ip, ack: true },
                    );
                }

                if (groupMember.roomName) {
                    members.push(groupMember.roomName);
                }
            }

            if (ip && members.length) {
                await this.setState(
                    { device: 'root', channel: ip, state: 'members' },
                    { val: members.join(','), ack: true },
                );
            }

            if (ip && membersChannels.length) {
                await this.setState(
                    { device: 'root', channel: ip, state: 'membersChannels' },
                    { val: membersChannels.join(','), ack: true },
                );
                await this.syncGroupPlayback(ip);
            }
        }

        // A speaker that left its group still shows the playback of the group - read its own one (#121).
        // After all groups, so that its old group has already been told that it is gone.
        const left = speakersLeftGroup(this.groupCoordinator, coordinators);
        Object.assign(this.groupCoordinator, coordinators);
        for (const ip of left) {
            const device = this.backend?.getDeviceByUuid(this.channels[ip].uuid);
            if (device?.state) {
                this.log.debug(`${ip} left its group, take its own playback state`);
                await this.takeSonosState(ip, device.state);
            }
        }

        if (!this.playlistsLoaded && this.backend?.devices?.length) {
            await this.updateMediaLists();
        }

        // the first speakers are known now, so the alarms need not wait for the next poll
        if (!this.alarmIds && this.backend?.devices?.length) {
            void this.refreshAlarms();
        }

        void this.refreshTopology();
    }

    /**
     * Read the whole topology: give the channels of replaced speakers to the new ones, and mark the
     * speakers of stereo pairs. A refresh requested while one is running is done once more afterwards.
     */
    private async refreshTopology(): Promise<void> {
        if (this.topologyRefreshRunning) {
            this.topologyRefreshQueued = true;
            return;
        }
        this.topologyRefreshRunning = true;

        try {
            do {
                this.topologyRefreshQueued = false;
                await this.updateTopology();
            } while (this.topologyRefreshQueued && !this.unloading);
        } catch (e) {
            this.log.warn(`Cannot update the topology: ${e}`);
        } finally {
            this.topologyRefreshRunning = false;
        }
    }

    private async updateTopology(): Promise<void> {
        // any speaker answers for the whole household
        let topology: ZoneTopology | null = null;
        for (const device of this.backend?.devices || []) {
            try {
                topology = await readZoneGroupState(device.baseUrl);
                break;
            } catch (e) {
                this.log.debug(`Cannot read the topology from ${device.roomName}: ${e}`);
            }
        }
        if (!topology || !this.backend) {
            return;
        }

        await this.takeReplacedSpeakers(topology);
        await this.updateStereoPairs(topology);
    }

    /**
     * Give the channel of a speaker that is no longer part of the SONOS system to the speaker that has
     * its address now, e.g. a new model that replaced it (#140). A channel whose speaker is still there,
     * maybe under another address, stays with it - the log tells how to hand it over.
     *
     * @param topology the speakers of the household
     */
    private async takeReplacedSpeakers(topology: ZoneTopology): Promise<void> {
        const speakers = [...topology.members, ...topology.satellites];
        const household = new Set([...speakers.map(speaker => speaker.uuid), ...topology.vanished]);
        const name = (uuid: string): string => {
            const roomName = speakers.find(speaker => speaker.uuid === uuid)?.roomName;
            return roomName ? `${uuid} (${roomName})` : uuid;
        };

        const { taken, kept } = this.channelRegistry.takeOver(
            speakers.map(speaker => ({ uuid: speaker.uuid, ipChannel: speaker.ip.replace(/[.\s]+/g, '_') || null })),
            // @svrooij/sonos lists a speaker that is gone until the restart: the channel is handed over then
            uuid => household.has(uuid) || !!this.backend?.getDeviceByUuid(uuid),
        );

        for (const { channel, owner, uuid } of kept) {
            if (this.reportedConflicts.has(`${channel}/${uuid}`)) {
                continue;
            }
            this.reportedConflicts.add(`${channel}/${uuid}`);
            const ownerIp = speakers.find(speaker => speaker.uuid === owner)?.ip;
            this.log.info(
                `The speaker ${name(uuid)} has the address of root.${channel}, but the channel belongs to the speaker ${name(owner)}${ownerIp ? ` at ${ownerIp}` : ''}, which is still part of the SONOS system. If the new speaker replaces it, remove the old one in the SONOS app - or delete "uuid" in the native part of root.${channel} and restart the instance`,
            );
        }

        for (const { channel, owner, uuid } of taken) {
            this.log.info(
                `The speaker ${owner} of root.${channel} is no longer part of the SONOS system: the speaker ${name(uuid)} at its address takes the channel over`,
            );
            const info = this.channels[channel];
            if (!info) {
                continue;
            }
            info.uuid = uuid;
            info.player = null;
            const device = this.backend?.getDeviceByUuid(uuid);
            if (device?.state) {
                await this.takeSonosState(channel, device.state);
            }
        }
    }

    /**
     * Mark the speakers of stereo pairs: `pair_role`, `pair_partner` and the description of the channel
     *
     * @param topology the speakers of the household
     */
    private async updateStereoPairs(topology: ZoneTopology): Promise<void> {
        for (const member of topology.members) {
            const channel = this.channelRegistry.resolve(member.uuid, member.ip.replace(/[.\s]+/g, '_') || null);
            if (!channel || !this.channels[channel]) {
                continue;
            }
            // sonos-discovery does not know the hidden speaker of a pair, so its uuid comes from here
            this.channels[channel].uuid ||= member.uuid;
            await this.takeStereoPair(channel, member.pair);
        }
    }

    /**
     * Write the stereo pair of a channel
     *
     * @param channel the channel name
     * @param pair the pair of its speaker; undefined if the speaker is not paired
     */
    private async takeStereoPair(channel: string, pair: StereoPair | undefined): Promise<void> {
        const partner = pair
            ? this.channelRegistry.resolve(pair.partnerUuid, pair.partnerIp.replace(/[.\s]+/g, '_') || null) || ''
            : '';
        const previous = this.stereoPairs[channel];

        if (pair) {
            this.stereoPairs[channel] = { ...pair, partner };
            if (previous?.role !== pair.role || previous.partner !== partner || previous.invisible !== pair.invisible) {
                const partnerIp = pair.partnerIp || partner.replace(/_/g, '.');
                if (pair.invisible) {
                    this.log.info(
                        `root.${channel} is the ${pair.role} speaker of the stereo pair with ${partnerIp}: SONOS controls the pair through ${partnerIp} only`,
                    );
                } else {
                    this.log.debug(`root.${channel} is the ${pair.role} speaker of the stereo pair with ${partnerIp}`);
                }
            }
        } else if (previous) {
            delete this.stereoPairs[channel];
            this.log.info(`root.${channel} is not part of a stereo pair anymore`);
        }

        await this.setStateChangedAsync(`root.${channel}.pair_role`, pair?.role || '', true);
        await this.setStateChangedAsync(`root.${channel}.pair_partner`, partner, true);
        await this.updatePairDescription(
            channel,
            pair ? pairDescription(pair, pair.partnerIp || partner.replace(/_/g, '.')) : null,
        );
    }

    /**
     * Describe the stereo pair in the channel object. A description of the user is kept: only the
     * one this adapter wrote, marked in `native.pairDescription`, is changed or removed.
     *
     * @param channel the channel name
     * @param desc the description; null if the speaker is not paired
     */
    private async updatePairDescription(channel: string, desc: ioBroker.Translated | null): Promise<void> {
        const obj = await this.getObjectAsync(`root.${channel}`);
        if (!obj) {
            return;
        }
        const ours = Boolean(obj.native?.pairDescription);

        if (desc) {
            if ((obj.common.desc && !ours) || (ours && JSON.stringify(obj.common.desc) === JSON.stringify(desc))) {
                return;
            }
            // extend, not set: the uuid of the speaker may be stored into native at the same time (#140)
            await this.extendObjectAsync(`root.${channel}`, {
                common: { desc },
                native: { pairDescription: true },
            });
        } else if (ours) {
            delete obj.common.desc;
            delete obj.native.pairDescription;
            await this.setObjectAsync(`root.${channel}`, obj);
        }
    }

    private async takeSonosQueue(ip: string, player: SonosDevice, queue: SonosQueueEntry[]): Promise<void> {
        const _text: string[] = [];
        const _html: string[] = [];
        // `queue` joins the tracks with a comma, so a UI cannot split it back reliably - a title
        // may contain one. `queue_array` therefore carries the same tracks entry by entry.
        const _array: { artist?: string; title?: string; album?: string; cover?: string }[] = [];

        _html.push('<table class="sonosQueueTable">');

        for (let q = 0; q < queue.length; q++) {
            this.backend?.music.learnSerial(queue[q].uri || '');
            _text.push(`${queue[q].artist} - ${queue[q].title}`);
            _array.push({
                artist: queue[q].artist,
                title: queue[q].title,
                album: queue[q].album,
                cover: queue[q].albumArtUri ? `${player.baseUrl}${queue[q].albumArtUri}` : undefined,
            });
            _html.push(`
                        <tr class="sonosQueueRow" onclick="vis.setValue('${this.namespace}.root.${
                            player.channel
                        }.current_track_number', ${q + 1})">
                        <td class="sonosQueueTrackNumber">${q + 1}</td>
                        <td class="sonosQueueTrackCover"><img src="${player.baseUrl}${queue[q].albumArtUri}"></td>
                        <td class="sonosQueueTrackArtist">${queue[q].artist}</td>
                        <td class="sonosQueueTrackAlbum">${queue[q].album}</td>
                        <td class="sonosQueueTrackTitle">${queue[q].title}</td>
                        </tr>
                        `);
        }

        _html.push('</table>');

        // Add script for auto-scroll playlist
        _html.push(`
                    <script>
                    let element = document.getElementById("currentTrack");
                    if (element != undefined) element.scrollIntoView({behavior: "auto", block: "start", inline: "nearest"});
                    </script>
                    `);

        const qtext = _text.join(', ');
        const qhtml = _html.join('');

        await this.setState({ device: 'root', channel: ip, state: 'queue' }, { val: qtext, ack: true });
        await this.setState(
            { device: 'root', channel: ip, state: 'queue_array' },
            { val: JSON.stringify(_array), ack: true },
        );
        this.log.debug(`queue for ${player.baseUrl}: ${qtext}`);
        await this.setState({ device: 'root', channel: ip, state: 'queue_html' }, { val: qhtml, ack: true });
        this.log.debug(`queue for ${player.baseUrl}: ${qhtml}`);
    }

    /**
     * Find the IP address of a known player and ensure, that a channel for it exists
     *
     * @param uuid UUID of the player
     * @returns the IP address (with underscores) or null if the player or the channel is unknown
     */
    private getIpOfPlayer(uuid: string): string | null {
        const ip = this.backend?.getDeviceByUuid(uuid)?.channel;

        return ip && this.channels[ip] ? ip : null;
    }

    /**
     * Update queue: highlight current track in html-queue
     *
     * @param playerIp IP address (with underscores) of the player
     * @param trackNumber number of the current track
     */
    private async updateHtmlQueue(playerIp: string, trackNumber: number): Promise<void> {
        // Get current html-queue
        const playerDp = `${this.namespace}.root.${playerIp}`;
        const state = await this.getStateAsync(`${playerDp}.queue_html`);

        if (!state?.val) {
            this.log.debug(`Update html-queue for ${playerIp}: html-queue is empty`);
            return;
        }

        this.log.debug(`Update html-queue for ${playerIp}: current html-queue is ${state.val as string}`);

        // Remove old highlighting
        let queue = (state.val as string).replace(
            'class="sonosQueueRow currentTrack" id="currentTrack"',
            'class="sonosQueueRow"',
        );

        // Get current track number
        this.log.debug(`Update html-queue for ${playerIp}: current track number is ${trackNumber}`);

        // Create RegEx pattern
        const regexPattern = `<tr class="sonosQueueRow" onclick="vis.setValue\\('sonos.[0-9].root.[0-9]{1,3}_[0-9]{1,3}_[0-9]{1,3}_[0-9]{1,3}.current_track_number', ${trackNumber}\\)">`;
        this.log.debug(`Update html-queue for ${playerIp}: RegEx pattern is ${regexPattern}`);

        // Match current track in queue
        const currentTrack = queue.match(new RegExp(regexPattern, 'gm'));

        if (!currentTrack) {
            this.log.debug(`Update html-queue for ${playerIp}: no RegEx match`);
            return;
        }

        this.log.debug(`Update html-queue for ${playerIp}: got match ${currentTrack.toString()}`);

        // Add id and class to current track
        const currentTrackHighlight = currentTrack
            .toString()
            .replace('class="sonosQueueRow"', 'class="sonosQueueRow currentTrack" id="currentTrack"');
        this.log.debug(
            `Update html-queue for ${playerIp}: new html string for current track is ${currentTrackHighlight}`,
        );

        // Replace html for current track in queue
        queue = queue.replace(currentTrack.toString(), currentTrackHighlight);
        this.log.debug(`Update html-queue ${playerIp}: new queue is ${queue}`);

        // set queue to dp
        await this.setState(`${playerDp}.queue_html`, { val: queue, ack: true });
    }

    /**
     * The household to attach to (#462). With an S1 and an S2 system in the same network the
     * backends would otherwise take whichever answers the discovery first.
     *
     * @returns the household from the settings or from the first configured speaker that answers,
     *      and that speaker. Both are empty without a setting and without configured speakers.
     */
    private async resolveHousehold(): Promise<{ household: string | null; seedHost?: string }> {
        const configured = (this.config.householdId || '').trim() || null;

        for (const device of this.config.devices || []) {
            const ip = (device.ip || '').trim();
            if (!ip || this.unloading) {
                continue;
            }
            const id = await getHouseholdId(`http://${ip}:1400`);
            if (id && (!configured || id === configured)) {
                this.log.info(`Using SONOS household ${id} (from ${ip})`);
                return { household: id, seedHost: ip };
            }
        }

        if (configured) {
            this.log.info(`Using SONOS household ${configured} (from the settings)`);
        } else if ((this.config.devices || []).length) {
            this.log.warn(
                'Cannot read the SONOS household from the configured devices, attaching to the first one that answers',
            );
        }
        return { household: configured };
    }

    private async main(): Promise<void> {
        this.config.fadeIn = parseInt(String(this.config.fadeIn), 10) || 0;
        this.config.fadeOut = parseInt(String(this.config.fadeOut), 10) || 0;
        // Settings saved by the old admin page hold the interval as a string. js-controller rejects
        // that as interval of a timer, and the error aborted every update of the playback states.
        const elapsedInterval = parseInt(String(this.config.elapsedInterval), 10);
        this.config.elapsedInterval = elapsedInterval > 0 ? elapsedInterval : 5000;

        await this.syncConfig();
        if (this.unloading) {
            return;
        }

        this.cacheDir = path.join(utils.getAbsoluteDefaultDataDir(), 'sonosCache') + path.sep;

        // create directory for cached files
        if (!fs.existsSync(this.cacheDir)) {
            fs.mkdirSync(this.cacheDir);
        }

        void this.cleanCoverCache();
        this.setInterval(() => void this.cleanCoverCache(), COVER_CACHE_PRUNE_MS);

        await this.restoreMissingCovers();
        if (this.unloading) {
            return;
        }

        // Two client libraries are shipped side by side while the new one is being proven out.
        // A tester who hits a problem flips this setting instead of downgrading the adapter.
        const tokenFile = this.getTokenFile();

        // must exist before the backend, which opens its event port right away
        this.usedResources = new UsedResources(this);

        const { household, seedHost } = await this.resolveHousehold();
        if (this.unloading) {
            return;
        }

        if (this.config.backend === 'svrooij') {
            this.log.info('Using the @svrooij/sonos backend (experimental)');
            const listenerPort = Number(this.config.listenerPort) || 6329;
            await this.usedResources.check(
                listenerPort,
                'the speakers cannot send events. Stop the other instance or change the event port in the settings',
            );
            // the check waits up to 5 seconds for the host, the adapter could be stopped meanwhile
            if (this.unloading) {
                return;
            }
            this.backend = new SvrooijBackend({ tokenFile, listenerPort, log: this.log, household, seedHost });
        } else {
            await this.usedResources.check(3500, 'sonos-discovery will listen on the next free port');
            if (this.unloading) {
                return;
            }
            this.backend = new DiscoveryBackend({
                log: this.log,
                cacheDir: this.cacheDir,
                port: this.config.webserverPort,
                tokenFile,
                household,
            });
        }

        const events: SonosBackendEvent[] = [
            'topology-change',
            'transport-state',
            'group-volume',
            'group-mute',
            'volume',
            'mute',
            'favorites',
            // 'treble' and 'bass' are deliberately not subscribed: sonos-discovery never emits
            // them. The backend can deliver them, so a later backend can switch them on.
        ];

        // the channel of a speaker is the one it is bound to, not the one of its current address (#140)
        this.backend.channelResolver = (uuid, ipChannel) => this.channelRegistry.resolve(uuid, ipChannel);

        events.forEach(event =>
            this.backend?.on(event, data =>
                this.processSonosEvents(event, data).catch(e => this.log.error(`Cannot process ${event}: ${e}`)),
            ),
        );

        // the backend already reads the queue, the adapter only caches it
        this.backend.on('queue', data => {
            this.queues[data.uuid] = data.queue;
            this.processSonosEvents('queue', data).catch(e => this.log.error(`Cannot loadQueue: ${e}`));
        });

        try {
            await this.backend.start();
        } catch (e) {
            this.log.error(`Cannot start the SONOS backend: ${e}`);
        }
        if (this.unloading) {
            return;
        }

        await this.checkAlive();
        if (this.unloading) {
            return;
        }
        this.setInterval(() => void this.checkAlive(), ALIVE_INTERVAL_MS);

        void this.refreshAlarms();
        this.setInterval(() => void this.refreshAlarms(), ALARM_POLL_MS);

        void this.checkDevices();
        this.setInterval(() => void this.checkDevices(), DEVICE_POLL_MS);

        void this.checkSleepTimers();
        this.setInterval(() => void this.checkSleepTimers(), SLEEP_TIMER_POLL_MS);

        this.subscribeStates('*');
    }

    /**
     * Run an alarm task after the ones before it, see {@link alarmTask}
     *
     * @param task the task
     */
    private queueAlarmTask(task: () => Promise<void>): Promise<void> {
        const run = this.alarmTask.then(task);
        this.alarmTask = run.catch(() => {
            // the caller reports it
        });
        return run;
    }

    /** Read the alarms of the household into the objects, unless a read is waiting already */
    private refreshAlarms(): Promise<void> {
        if (this.alarmRefreshQueued) {
            return this.alarmTask;
        }
        this.alarmRefreshQueued = true;

        return this.queueAlarmTask(async () => {
            this.alarmRefreshQueued = false;
            try {
                await this.updateAlarms();
                this.alarmError = '';
            } catch (e) {
                // unload has closed the databases meanwhile
                if (this.unloading) {
                    return;
                }
                const message = `Cannot read the alarms: ${e}`;
                if (message !== this.alarmError) {
                    this.log.warn(message);
                    this.alarmError = message;
                } else {
                    this.log.debug(message);
                }
            }
        });
    }

    /** Reflect the alarms of the household in `alarms.<ID>` and in `alarm_next` of every speaker (#65, #325) */
    private async updateAlarms(): Promise<void> {
        const backend = this.backend;
        if (!backend?.devices.length) {
            return;
        }

        const alarms = await backend.alarms.list();
        if (!this.backend || this.unloading) {
            return;
        }

        if (!this.alarmIds) {
            // the alarms of the last run, some of them may have been deleted meanwhile
            const channels = await this.getObjectViewAsync('system', 'channel', {
                startkey: `${this.namespace}.alarms.`,
                endkey: `${this.namespace}.alarms.香`,
            });
            this.alarmIds = new Set(
                channels.rows.map(row => parseInt(row.id.split('.').pop()!, 10)).filter(id => !isNaN(id)),
            );
        }

        const now = new Date();
        for (const alarm of alarms) {
            await this.takeSonosAlarm(alarm, now);
        }

        const ids = new Set(alarms.map(alarm => alarm.id));
        for (const id of this.alarmIds) {
            if (!ids.has(id)) {
                await this.delObjectAsync(`alarms.${id}`, { recursive: true });
                delete this.alarmNames[id];
            }
        }
        this.alarmIds = ids;

        for (const device of backend.devices) {
            if (device.channel && this.channels[device.channel]) {
                const starts = alarms
                    .filter(alarm => alarm.roomUuid === device.uuid)
                    .map(alarm => nextAlarmStart(alarm, now))
                    .filter((start): start is number => start !== null);

                await this.setStateChangedAsync(
                    `root.${device.channel}.alarm_next`,
                    starts.length ? Math.min(...starts) : null,
                    true,
                );
            }
        }
    }

    /**
     * Write one alarm to `alarms.<ID>`, creating the objects the first time
     *
     * @param alarm the alarm
     * @param now the time to calculate `next_start` from
     */
    private async takeSonosAlarm(alarm: SonosAlarm, now: Date): Promise<void> {
        const channelId = `alarms.${alarm.id}`;
        const roomName = this.backend?.getDeviceByUuid(alarm.roomUuid)?.roomName || alarm.roomUuid;
        const values = alarmStateValues(alarm, roomName, now);
        const name = `${roomName} ${values.time}`;

        if (this.alarmNames[alarm.id] !== name) {
            await this.extendObjectAsync(channelId, { type: 'channel', common: { name }, native: {} });
        }

        if (this.alarmNames[alarm.id] === undefined) {
            // the first time in this run: the alarm is new, or its objects are from an older version
            const definitions = getAlarmStates();
            for (const state of Object.keys(definitions)) {
                await this.setObjectNotExistsAsync(`${channelId}.${state}`, {
                    type: 'state',
                    common: { name: state, ...definitions[state] } as ioBroker.StateCommon,
                    native: {},
                });
            }
        }
        this.alarmNames[alarm.id] = name;

        for (const [state, val] of Object.entries(values)) {
            await this.setStateChangedAsync(`${channelId}.${state}`, val, true);
        }
    }

    /**
     * Change, delete or create an alarm (#325), then show the alarms as SONOS has them
     *
     * @param path `create` or `<ID>.<state>`
     * @param value the written value
     */
    private controlAlarm(path: string, value: ioBroker.StateValue): Promise<void> {
        return this.queueAlarmTask(async () => {
            try {
                await this.changeAlarm(path, value);
            } catch (e) {
                this.log.error(`Cannot change the alarm ${path}: ${e instanceof Error ? e.message : e}`);
            }

            // this also restores the value a refused command left behind
            try {
                await this.updateAlarms();
            } catch (e) {
                this.log.warn(`Cannot read the alarms: ${e}`);
            }
        });
    }

    /**
     * Send one command to the alarms, see {@link controlAlarm}
     *
     * @param path `create` or `<ID>.<state>`
     * @param value the written value
     */
    private async changeAlarm(path: string, value: ioBroker.StateValue): Promise<void> {
        const backend = this.backend;
        if (!backend) {
            throw new Error('the adapter is not connected to SONOS yet');
        }

        const lookup: AlarmLookup = {
            roomUuid: room => this.findRoomUuid(room),
            findFavorite: title => backend.alarms.findFavorite(title),
        };

        if (path === 'create') {
            const settings = typeof value === 'string' ? JSON.parse(value) : value;
            if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
                throw new Error('expected a JSON object like {"room": "Bedroom", "time": "07:00"}');
            }
            const id = await backend.alarms.create(await newAlarm(settings, lookup));
            this.log.info(`Created the alarm ${id}`);
            return;
        }

        const [idText, setting] = path.split('.');
        const alarm = (await backend.alarms.list()).find(item => String(item.id) === idText);
        if (!alarm) {
            throw new Error('the alarm does not exist any more');
        }

        if (setting === 'delete') {
            if (value) {
                await backend.alarms.destroy(alarm.id);
            }
            return;
        }

        await applyAlarmSetting(alarm, setting, value, lookup);
        await backend.alarms.update(alarm);
    }

    /**
     * uuid of the speaker with this room name, IP address or channel name
     *
     * @param room as written by the user
     */
    private findRoomUuid(room: string): string | undefined {
        const wanted = room.trim().toLowerCase();
        return this.backend?.devices.find(
            device => device.ip === wanted || device.channel === wanted || device.roomName.toLowerCase() === wanted,
        )?.uuid;
    }

    /**
     * Write `alive` of a speaker and its inverse `unreach`
     *
     * `unreach` (role `indicator.maintenance.unreach`) is what the type-detector reads for a media player;
     * `alive` (role `indicator.reachable`) stays for the scripts and views that use it.
     *
     * @param channel the IP address with underscores
     * @param alive whether the speaker is reachable
     * @param onlyChanged write the states only when their value changes
     */
    private async setAlive(channel: string, alive: boolean, onlyChanged = false): Promise<void> {
        if (onlyChanged) {
            await this.setStateChangedAsync(`root.${channel}.alive`, alive, true);
            await this.setStateChangedAsync(`root.${channel}.unreach`, !alive, true);
        } else {
            await this.setStateAsync(`root.${channel}.alive`, alive, true);
            await this.setStateAsync(`root.${channel}.unreach`, !alive, true);
        }
    }

    /**
     * Update `alive` of every speaker from whether its control port 1400 accepts a connection (#252)
     *
     * `true` is set at the first successful check, `false` only after {@link ALIVE_MAX_FAILURES}
     * failed ones in a row. The state is written only when it changes.
     */
    private async checkAlive(): Promise<void> {
        if (this.aliveCheckRunning) {
            return;
        }
        this.aliveCheckRunning = true;

        try {
            await Promise.all(
                Object.keys(this.channels).map(async channel => {
                    const reachable = await isReachable(this.channelIp(channel), 1400, ALIVE_TIMEOUT_MS);

                    // unload has set everything to false meanwhile
                    if (!this.backend) {
                        return;
                    }

                    if (reachable) {
                        this.aliveFailures[channel] = 0;
                        await this.setAlive(channel, true, true);
                    } else {
                        this.aliveFailures[channel] = (this.aliveFailures[channel] || 0) + 1;
                        if (this.aliveFailures[channel] >= ALIVE_MAX_FAILURES) {
                            await this.setAlive(channel, false, true);
                        }
                    }
                }),
            );
        } catch (e) {
            this.log.warn(`Cannot check whether the speakers are reachable: ${e}`);
        } finally {
            this.aliveCheckRunning = false;
        }
    }

    /**
     * IP address of a channel
     *
     * @param channel the IP address with underscores
     */
    private channelIp(channel: string): string {
        // the speaker may have got a new address meanwhile - the channel keeps the one of its name (#140)
        return (
            this.backend?.getDeviceByChannel(channel)?.ip ||
            (this.channels[channel].obj?.native?.ip as string) ||
            channel.replace(/_/g, '.')
        );
    }

    /**
     * Read the optional features of every speaker: battery (#116, #211), status LED (#253) and button lock (#66)
     *
     * The states of a feature are created when a speaker reports it for the first time, so the
     * other speakers do not get them, and a speaker that does not have it is not asked again.
     * A speaker that is asleep or away is asked again at the next check.
     */
    private async checkDevices(): Promise<void> {
        await Promise.all(
            Object.keys(this.channels).map(async channel => {
                const ip = this.channelIp(channel);
                const known = (this.features[channel] ||= {});

                for (const feature of Object.keys(OPTIONAL_FEATURES) as OptionalFeature[]) {
                    if (known[feature] === false) {
                        continue;
                    }

                    let values;
                    try {
                        values = await OPTIONAL_FEATURES[feature](ip);
                    } catch (e) {
                        // the other features would wait for the same timeout
                        this.log.debug(`Cannot read the ${feature} of ${ip}: ${e}`);
                        return;
                    }

                    if (this.unloading) {
                        return;
                    }

                    try {
                        if (!values) {
                            known[feature] = false;
                            continue;
                        }

                        if (!known[feature]) {
                            for (const [state, definition] of Object.entries(optionalStates[feature])) {
                                await this.createSonosState(channel, state, definition);
                            }
                            known[feature] = true;
                        }

                        for (const [state, val] of Object.entries(values)) {
                            await this.setStateChangedAsync(`root.${channel}.${state}`, val, true);
                        }
                    } catch (e) {
                        this.log.warn(`Cannot write the ${feature} of ${ip}: ${e}`);
                    }
                }
            }),
        );
    }

    /**
     * Switch the status LED or the button lock of a speaker (#253, #66)
     *
     * @param channel channel of the speaker
     * @param setting `led` or `button_lock`
     * @param on true to switch the LED on or to lock the buttons
     */
    private async setDeviceSwitch(channel: string, setting: string, on: boolean): Promise<void> {
        const baseUrl = `http://${this.channelIp(channel)}:1400`;
        if (setting === 'led') {
            await setLed(baseUrl, on);
        } else {
            await setButtonLock(baseUrl, on);
        }
        await this.setStateAsync(`root.${channel}.${setting}`, on, true);
    }

    /**
     * Whether `favorites_set` and `playlist_set` start playing on this speaker (#173)
     *
     * @param channel channel of the speaker the favorite was set on
     */
    private async isAutoplay(channel: string): Promise<boolean> {
        return (await this.getStateAsync(`root.${channel}.autoplay`))?.val !== false;
    }

    /** Show the remaining time of the sleep timer of every group in `sleep_timer` of its speakers (#66) */
    private async checkSleepTimers(): Promise<void> {
        const backend = this.backend;
        if (!backend) {
            return;
        }

        // the sleep timer belongs to the group, so each coordinator is asked once
        const remaining = new Map<string, Promise<number | null>>();

        await Promise.all(
            backend.devices.map(async device => {
                const channel = device.channel;
                if (!channel || !this.channels[channel]) {
                    return;
                }

                const coordinator = device.coordinator;
                if (!remaining.has(coordinator.uuid)) {
                    remaining.set(coordinator.uuid, getSleepTimer(coordinator.baseUrl));
                }

                try {
                    const seconds = await remaining.get(coordinator.uuid);
                    if (typeof seconds === 'number' && !this.unloading) {
                        await this.setStateChangedAsync(`root.${channel}.sleep_timer`, Math.ceil(seconds / 60), true);
                    }
                } catch (e) {
                    this.log.debug(`Cannot read the sleep timer of ${coordinator.roomName}: ${e}`);
                }
            }),
        );
    }

    /**
     * Set or cancel the sleep timer of a group (#66)
     *
     * @param coordinator coordinator of the group; the other speakers refuse the sleep timer
     * @param minutes minutes until the group stops, 0 cancels
     */
    private async setGroupSleepTimer(coordinator: SonosDevice, minutes: number | string): Promise<void> {
        const value = Number(minutes);
        if (!(value >= 0 && value < 24 * 60)) {
            throw new Error(`Invalid sleep timer "${minutes}", expected minutes from 0 to 1439`);
        }

        await setSleepTimer(coordinator.baseUrl, Math.round(value) * 60);
        await this.checkSleepTimers();
    }

    /** Remove the covers that were not used for a month from the cache (#222) */
    private async cleanCoverCache(): Promise<void> {
        try {
            const removed = await pruneCoverCache(this.cacheDir);
            if (removed) {
                this.log.info(`Removed ${removed} unused covers from ${this.cacheDir}`);
            }
        } catch (e: any) {
            this.log.warn(`Cannot clean up the cover cache: ${e.message}`);
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Sonos(options);
} else {
    // otherwise start the instance directly
    (() => new Sonos())();
}
