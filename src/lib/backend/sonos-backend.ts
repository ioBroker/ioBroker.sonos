import type {
    MediaBrowseItem,
    SmapiResult,
    SonosAlarm,
    SonosBackendEvent,
    SonosBackendEventMap,
    SonosDeviceState,
    SonosGroupState,
    SonosMediaEntry,
    SonosMusicService,
    SonosQueueEntry,
} from './types';

/**
 * The alarms of the household (#65, #325).
 *
 * Like the music service accounts they belong to the household, so any speaker answers for all
 * of them.
 */
export interface AlarmClockAccess {
    list(): Promise<SonosAlarm[]>;
    /** @returns the ID SONOS assigned to the new alarm */
    create(alarm: SonosAlarm): Promise<number>;
    /** Replace all settings of the alarm with {@link SonosAlarm.id} */
    update(alarm: SonosAlarm): Promise<void>;
    destroy(id: number): Promise<void>;
    /** URI and metadata of a favorite, found by its title; an alarm needs both to play a service */
    findFavorite(title: string): Promise<{ uri: string; metadata: string } | undefined>;
}

/**
 * Catalog access to the music services of the household.
 *
 * Services are addressed by name, and which speaker is asked does not matter - the accounts
 * belong to the household, not to a device.
 */
export interface MusicServiceAccess {
    /** True if the service offers a catalog that can be browsed and searched at all */
    hasCatalog(serviceName: string): Promise<boolean>;
    browse(serviceName: string, objectId: string, german: boolean): Promise<SmapiResult>;
    search(serviceName: string, term: string, german: boolean): Promise<SmapiResult>;
    /** Finish an account link the user started in the browser; true when a token was stored */
    completeLogin(serviceName: string): Promise<boolean>;
    /** Learn the account serial (`sn=`) from a URI the speakers report; a known serial is kept */
    learnSerial(uri: string): void;
    /** Replace the placeholder `sn=0` of a URI with the known account serial */
    withKnownSerial(uri: string): string;
}

/**
 * One SONOS speaker.
 *
 * Everything the adapter does to a speaker goes through this interface. The properties that
 * the adapter used to attach to the library's player object itself (`_address`, `_volume`,
 * `_isMuted`) are proper members here.
 */
export interface SonosDevice {
    /** `RINCON_...` */
    readonly uuid: string;
    /** Name of the speaker as configured in the SONOS app */
    readonly roomName: string;
    /** `http://<ip>:1400` */
    readonly baseUrl: string;
    /** IP address with dots, e.g. `192.168.1.50` */
    readonly ip: string | null;
    /**
     * Channel name used by this adapter. Initially the IP address with underscores; with a
     * {@link ChannelResolver} the channel the speaker was bound to, under any address (#140).
     */
    readonly channel: string | null;

    /** The device that coordinates the group this device plays in; the device itself when standalone */
    readonly coordinator: SonosDevice;
    /** True if the device plays in a group and is not the coordinator of it */
    readonly isGroupMember: boolean;
    /** All devices that share playback with this one, including itself */
    readonly groupMembers: SonosDevice[];

    readonly state: SonosDeviceState;
    readonly groupState: SonosGroupState;
    /** URI the player was told to play; `x-rincon:RINCON_...` while it follows a coordinator */
    readonly transportUri: string;
    /** DIDL metadata belonging to {@link transportUri} */
    readonly transportUriMetadata: string;

    /** Last volume seen by the adapter, kept so that TTS can restore it */
    volume: number;
    /** Last mute state seen by the adapter, kept so that TTS can restore it */
    muted: boolean;

    // playback ------------------------------------------------------------
    play(): Promise<void>;
    pause(): Promise<void>;
    next(): Promise<void>;
    previous(): Promise<void>;
    /** Jump to a position inside the current track */
    seekTime(seconds: number): Promise<void>;
    /** Jump to a track of the queue, 1-based */
    seekTrack(trackNo: number): Promise<void>;

    setShuffle(enabled: boolean): Promise<void>;
    /** `none`, `all` or `one` */
    setRepeat(mode: string): Promise<void>;
    setCrossfade(enabled: boolean): Promise<void>;

    // volume and sound ----------------------------------------------------
    setVolume(volume: number): Promise<void>;
    setMute(muted: boolean): Promise<void>;
    setGroupVolume(volume: number): Promise<void>;
    setGroupMute(muted: boolean): Promise<void>;
    setBass(value: number): Promise<void>;
    setTreble(value: number): Promise<void>;
    setNightMode(enabled: boolean): Promise<void>;
    setSpeechEnhancement(enabled: boolean): Promise<void>;

    // sources -------------------------------------------------------------
    /** Point the player at a URI without starting it */
    setTransportUri(uri: string, metadata?: string): Promise<void>;
    /**
     * Start a saved favorite by its title
     *
     * @param autoplay false only loads the favorite, without starting playback (#173)
     */
    playFavorite(title: string, autoplay?: boolean): Promise<void>;
    /**
     * Start a saved playlist by its title
     *
     * @param autoplay false only loads the playlist, without starting playback (#173)
     */
    playPlaylist(title: string, autoplay?: boolean): Promise<void>;

    // queue ---------------------------------------------------------------
    getQueue(): Promise<SonosQueueEntry[]>;
    /**
     * Append a URI to the queue
     *
     * @returns the number of the first enqueued track, so that it can be played directly
     */
    addToQueue(uri: string, metadata?: string): Promise<number>;
    removeFromQueue(trackNo: number): Promise<void>;
    clearQueue(): Promise<void>;

    // grouping ------------------------------------------------------------
    /** Leave the current group and play on its own */
    leaveGroup(): Promise<void>;

    // browsing ------------------------------------------------------------
    /** Children of a content directory container, e.g. `R:0`, `A:`, `S:` or `AI:` */
    browse(objectId: string): Promise<MediaBrowseItem[]>;
    /**
     * True if the speaker has an HDMI or optical input. Only soundbars and amps do, and the
     * answer never changes, so implementations cache it.
     */
    hasTvInput(): Promise<boolean>;
    /**
     * The audio format the TV input currently receives, e.g. `Dolby Digital 5.1`.
     * Empty while there is no signal, and for speakers without a TV input.
     */
    tvAudioFormat(): Promise<string>;
}

/**
 * The SONOS household.
 *
 * Created once at adapter start. `main.ts` knows this interface and nothing below it.
 */
/**
 * Decides the channel of a device
 *
 * @param uuid UUID of the device
 * @param ipChannel its current IP address with underscores
 * @returns the channel name, or null if the device has none
 */
export type ChannelResolver = (uuid: string, ipChannel: string | null) => string | null;

export interface SonosBackend {
    /** All known devices */
    readonly devices: SonosDevice[];
    /** Decides the `channel` of the devices; without it the channel is the IP address with underscores */
    channelResolver: ChannelResolver | null;
    /** Music services the household reports, keyed by service name */
    readonly musicServices: Record<string, SonosMusicService>;
    /** Address the speakers can reach this adapter at, used for the TTS files */
    readonly localEndpoint: string;
    /** Catalog access to the music services */
    readonly music: MusicServiceAccess;
    /** The alarms of the household */
    readonly alarms: AlarmClockAccess;

    /** Discover the household. Must be awaited before anything else is used. */
    start(): Promise<void>;

    getDeviceByUuid(uuid: string): SonosDevice | undefined;
    /** Look a device up by its channel name, so the IP address with underscores */
    getDeviceByChannel(channel: string): SonosDevice | undefined;

    getFavorites(): Promise<SonosMediaEntry[]>;
    getPlaylists(): Promise<SonosMediaEntry[]>;

    on<E extends SonosBackendEvent>(event: E, listener: (data: SonosBackendEventMap[E]) => void): void;

    dispose(): void;
}
