/**
 * Definitions of the ioBroker states, that are created for every sonos device
 */

/** Definition of one state. Some entries use additional attributes, like `values`, so an index signature is required */
export type StateDefinition = Partial<ioBroker.StateCommon> & Record<string, unknown>;

/** Speaker features whose states are created only once a speaker reports the feature */
export type OptionalFeature = 'battery' | 'led' | 'button_lock';

/**
 * States of {@link OptionalFeature}: only the speakers that have them get them.
 * Move and Roam report a battery (#116, #211). The status LED (#253) and the button lock (#66) are
 * created for every device that answers them, a Boost or a Bridge included.
 */
export const optionalStates: Record<OptionalFeature, Record<string, StateDefinition>> = {
    battery: {
        battery_level: {
            type: 'number',
            read: true,
            write: false,
            role: 'value.battery',
            unit: '%',
            min: 0,
            max: 100,
            desc: 'Charge of the battery',
            name: 'Battery level',
        },
        battery_charging: {
            type: 'boolean',
            read: true,
            write: false,
            role: 'indicator',
            desc: 'The speaker is on its charging base or on USB power',
            name: 'Battery charging',
        },
    },
    led: {
        led: {
            type: 'boolean',
            read: true,
            write: true,
            role: 'switch',
            desc: 'Status LED of the speaker',
            name: 'Status LED',
        },
    },
    button_lock: {
        button_lock: {
            type: 'boolean',
            read: true,
            write: true,
            role: 'switch',
            desc: 'The buttons on the speaker are locked',
            name: 'Button lock',
        },
    },
};

/** States, that were added after the first version of the adapter */
export const newGroupStates: Record<string, StateDefinition> = {
    add_to_group: {
        def: '',
        type: 'string',
        read: false,
        write: true,
        role: 'media',
        desc: 'Add a Player to a Group (Player to remove, Coordinator)',
    },
    remove_from_group: {
        def: '',
        type: 'string',
        read: false,
        write: true,
        role: 'media',
        desc: 'Remove a Player to a Group (Player to remove, Coordinator)',
    },
    coordinator: {
        // master of group
        def: '',
        type: 'string',
        read: true,
        write: true,
        role: 'media.coordinator',
        desc: 'Indicates coordinator of group',
    },
    group_volume: {
        type: 'number',
        read: true,
        write: true,
        role: 'level.volume.group',
        min: 0,
        max: 100,
        desc: 'State and control of group volume',
    },
    group_muted: {
        def: false,
        type: 'boolean',
        read: true,
        write: true,
        role: 'media.mute.group',
        desc: 'Group is muted',
    },
    members: {
        // indicator.reachable -    if player alive (read only)
        type: 'string',
        read: true,
        write: false,
        role: 'indicator.members',
        desc: 'Group members',
    },
    membersChannels: {
        // indicator.reachable -    if player alive (read only)
        type: 'string',
        read: true,
        write: false,
        role: 'indicator.members',
        desc: 'Group members Channels',
    },
    playlist_set: {
        // media.playlist.set -    select Sonos playlist (write only)
        def: '',
        type: 'string',
        read: false,
        write: true,
        role: 'media.playlist.set',
        desc: 'Set Sonos playlist to play',
        name: 'Playlist set',
    },
    playlist_list: {
        def: '',
        type: 'string',
        read: true,
        write: false,
        role: 'media.playlist',
        desc: 'List of Sonos playlists, divided by comma',
        name: 'Playlist list',
    },
    playlist_list_array: {
        def: '',
        type: 'array',
        read: true,
        write: false,
        role: 'media.playlist',
        desc: 'Array of Sonos playlists',
        name: 'Playlist array',
    },
};

// Definition of all states, that every sonos channel must have
export function getChannelStates(): Record<string, StateDefinition> {
    const states: Record<string, StateDefinition> = {
        state_simple: {
            // media.state -            Text state of player: stop, play, pause (read, write)
            def: false,
            type: 'boolean',
            read: true,
            write: true,
            role: 'media.state',
            desc: 'Play or pause',
            name: 'Binary play/pause state',
        },
        play: {
            // play command
            type: 'boolean',
            read: false,
            write: true,
            role: 'button.play',
            desc: 'play',
            name: 'Play button',
        },
        stop: {
            // stop command
            type: 'boolean',
            read: false,
            write: true,
            role: 'button.stop',
            desc: 'stop',
            name: 'Stop button',
        },
        pause: {
            // pause command
            type: 'boolean',
            read: false,
            write: true,
            role: 'button.pause',
            desc: 'pause',
            name: 'Pause button',
        },
        prev: {
            // prev command
            type: 'boolean',
            read: false,
            write: true,
            role: 'button.prev',
            desc: 'prev',
            name: 'Previous button',
        },
        next: {
            // next command
            type: 'boolean',
            read: false,
            write: true,
            role: 'button.next',
            desc: 'next',
            name: 'Next button',
        },
        seek: {
            // seek command and indication
            type: 'number',
            read: true,
            write: true,
            unit: '%',
            min: 0,
            max: 100,
            role: 'media.seek',
            desc: 'Seek position in percent',
            name: 'Seek position',
        },
        state: {
            // media.state -            Text state of player: stop, play, pause (read, write)
            def: 'stop',
            type: 'string',
            read: true,
            write: true,
            values: 'stop,play,pause,next,previous,mute,unmute',
            role: 'media.state',
            desc: 'Play, stop, or pause, next, previous, mute, unmute',
            name: 'String state',
        },
        volume: {
            // level.volume -           volume level (read, write)
            type: 'number',
            read: true,
            write: true,
            role: 'level.volume',
            min: 0,
            max: 100,
            desc: 'State and control of volume',
            name: 'Player volume',
        },
        treble: {
            // level.treble -           treble level (only write)
            type: 'number',
            read: false,
            write: true,
            role: 'level.treble',
            min: -10,
            max: 10,
            desc: 'State and control of treble',
            name: 'Player treble',
        },
        bass: {
            // level.bass -           bass level (only write)
            type: 'number',
            read: false,
            write: true,
            role: 'level.bass',
            min: -10,
            max: 10,
            desc: 'State and control of bass',
            name: 'Player bass',
        },
        night_mode: {
            def: false,
            type: 'boolean',
            read: true,
            write: true,
            role: 'switch',
            desc: 'Night sound (home theater HDMI)',
            name: 'Night sound',
        },
        speech_enhancement: {
            def: false,
            type: 'boolean',
            read: true,
            write: true,
            role: 'switch',
            desc: 'Speech enhancement / dialog (home theater HDMI)',
            name: 'Speech enhancement',
        },
        muted: {
            // media.muted -            is muted (read only)
            def: false,
            type: 'boolean',
            read: true,
            write: true,
            role: 'media.mute',
            desc: 'Is muted',
            name: 'Player mute',
        },
        current_title: {
            // media.current.title -    current title (read only)
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'media.title',
            desc: 'Title of current played song',
            name: 'Current title',
        },
        current_artist: {
            // media.current.artist -   current artist (read only)
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'media.artist',
            desc: 'Artist of current played song',
            name: 'Current artist',
        },
        current_album: {
            // media.current.album -    current album (read only)
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'media.album',
            desc: 'Album of current played song',
            name: 'Current album',
        },
        current_cover: {
            // media.current.cover -    current url to album cover (read only)
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'media.cover',
            desc: 'Cover image of current played song',
            name: 'Current cover URL',
        },
        current_duration: {
            // media.current.duration - duration as HH:MM:SS (read only)
            def: 0,
            type: 'number',
            read: true,
            write: false,
            unit: 'seconds',
            role: 'media.duration',
            desc: 'Duration of current played song in seconds',
            name: 'Current song duration',
        },
        current_duration_s: {
            // media.current.duration - duration in seconds (read only)
            def: '00:00',
            type: 'string',
            read: true,
            write: false,
            unit: 'interval',
            role: 'media.duration.text',
            desc: 'Duration of current played song as HH:MM:SS',
            name: 'Current duration',
        },
        current_type: {
            // media.type -            type of stream (read only)
            def: 0,
            type: 'number',
            read: true,
            write: false,
            role: 'media.type',
            states: { 0: 'track', 1: 'radio', 2: 'line_in' },
            desc: 'Type of Stream (0 = track, 1 = radio, 2 = line_in)',
            name: 'Current stream type',
        },
        current_station: {
            // media.current.station -   current station (read only)
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'media.station',
            desc: 'Radio station currently played',
            name: 'Current radio station',
        },
        current_track_number: {
            // media.trackNo -   current track number
            def: 1,
            type: 'number',
            read: true,
            write: true,
            role: 'media.trackNo',
            desc: 'Current track number',
            name: 'Current track number',
        },
        alive: {
            // indicator.reachable -    if player alive (read only)
            type: 'boolean',
            read: true,
            write: false,
            role: 'indicator.reachable',
            desc: 'If sonos alive or not',
            name: 'Connection status',
        },
        unreach: {
            // indicator.maintenance.unreach - the inverse of `alive`. The type-detector reads it for a
            // media player; it has deprecated `indicator.reachable`, which `alive` keeps for existing scripts
            type: 'boolean',
            read: true,
            write: false,
            role: 'indicator.maintenance.unreach',
            desc: 'Speaker is not reachable (the inverse of alive)',
            name: 'Not reachable',
        },
        current_elapsed: {
            // media.current.elapsed -  elapsed time in seconds
            def: 0,
            type: 'number',
            read: true,
            write: true,
            unit: 'seconds',
            role: 'media.elapsed',
            desc: 'Elapsed time of current played song in seconds',
            name: 'Elapsed time in seconds',
        },
        current_elapsed_s: {
            // media.current.elapsed -  elapsed time in HH:MM:SS
            def: '00:00',
            type: 'string',
            read: true,
            write: true,
            unit: 'interval',
            role: 'media.elapsed.text',
            desc: 'Elapsed time of current played song as HH:MM:SS',
            name: 'Elapsed time as text',
        },
        favorites_list: {
            // media.favorites.list -   list of favorites channel (read only)
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'media.favorites.list',
            desc: 'List of favorites song or stations, divided by comma',
            name: 'Favorites list',
        },
        favorites_list_array: {
            // media.favorites.array -   list of favorite channels in JSON format (read only)
            def: '',
            type: 'array',
            read: true,
            write: false,
            role: 'media.favorites.array',
            desc: 'Array of favorites song or stations',
            name: 'Favorites Array',
        },
        favorites_list_html: {
            // favorites html list
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'state',
            desc: 'List of favorites song or stations as html table',
            name: 'Favorites list html',
        },
        favorites_set: {
            // media.favorites.set -    select favorites from list (write only)
            def: '',
            type: 'string',
            read: false,
            write: true,
            role: 'media.favorites.set',
            desc: 'Set favorite from the list to play',
            name: 'Favorites set',
        },
        autoplay: {
            // #173
            def: true,
            type: 'boolean',
            read: true,
            write: true,
            role: 'switch',
            desc: 'Start playing after favorites_set and playlist_set; false only loads the favorite or playlist',
            name: 'Play after setting a favorite',
        },
        tts: {
            // play text to speech mp3 file
            def: '',
            type: 'string',
            read: false,
            write: true,
            role: 'media.tts',
            desc: 'Set text2speech mp3 file to play',
            name: 'Text to speech',
        },
        shuffle: {
            // Shuffle mode: true or false
            def: false,
            type: 'boolean',
            read: true,
            write: true,
            role: 'media.mode.shuffle',
            desc: 'Shuffle mode',
            name: 'Shuffle',
        },
        repeat: {
            // repeat mode: true or false
            def: 0,
            type: 'number',
            read: true,
            write: true,
            role: 'media.mode.repeat',
            states: { 0: 'none', 1: 'all', 2: 'one' },
            desc: 'Repeat mode',
            name: 'Repeat',
        },
        crossfade: {
            // crossfade mode: true or false
            def: false,
            type: 'boolean',
            read: true,
            write: true,
            role: 'media.mode.crossfade',
            desc: 'Crossfade mode',
            name: 'Crossfade',
        },
        queue: {
            // queue
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'state',
            name: 'Play queue',
        },
        queue_array: {
            // the same tracks as `queue`, but as JSON so a UI can address a single entry
            def: '[]',
            type: 'array',
            read: true,
            write: false,
            role: 'media',
            desc: 'Play queue as JSON array of { artist, title, album, cover }',
            name: 'Play queue array',
        },
        queue_html: {
            // queue html table
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'state',
            name: 'Play queue html',
        },
        recent_tracks: {
            def: '[]',
            type: 'array',
            read: true,
            write: false,
            role: 'media',
            desc: 'Recently played tracks as JSON array',
            name: 'Recent tracks',
        },
        play_uri: {
            def: '',
            type: 'string',
            read: false,
            write: true,
            role: 'media',
            desc: 'Play a URI on this player',
            name: 'Play URI',
        },
        media_browse: {
            def: '',
            type: 'string',
            read: false,
            write: true,
            role: 'media',
            desc: 'Browse a Sonos content directory or SMAPI object id (root, R:0, service:Spotify, smapi:…)',
            name: 'Browse media',
        },
        media_browse_result: {
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'media',
            desc: 'JSON result of the last media browse',
            name: 'Browse media result',
        },
        media_play: {
            def: '',
            type: 'string',
            read: false,
            write: true,
            role: 'media',
            desc: 'Play a browsed media item as JSON {uri, metadata, favorite, playlist, tv}',
            name: 'Play browsed media',
        },
        sleep_timer: {
            type: 'number',
            read: true,
            write: true,
            role: 'level.timer',
            unit: 'min',
            min: 0,
            max: 1439,
            desc: 'Minutes until the group stops playing; write 0 to cancel the sleep timer',
            name: 'Sleep timer',
        },
        alarm_next: {
            // e.g. to switch on a wake-up light a few minutes before (#65)
            type: 'number',
            read: true,
            write: false,
            role: 'value.time',
            desc: 'When the next enabled alarm of this room rings, null if there is none',
            name: 'Next alarm',
        },
        pair_role: {
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'text',
            desc: 'left or right speaker of a stereo pair, empty if the speaker is not paired',
            name: 'Stereo pair role',
        },
        pair_partner: {
            def: '',
            type: 'string',
            read: true,
            write: false,
            role: 'text',
            desc: 'Channel of the other speaker of the stereo pair, e.g. 192_168_1_21; empty if the speaker is not paired',
            name: 'Stereo pair partner',
        },
    };

    for (const g in newGroupStates) {
        states[g] = newGroupStates[g];
    }

    return states;
}

/** States of every alarm under `alarms.<ID>` (#65, #325) */
export function getAlarmStates(): Record<string, StateDefinition> {
    return {
        enabled: {
            type: 'boolean',
            read: true,
            write: true,
            role: 'switch.enable',
            name: 'Enabled',
        },
        time: {
            type: 'string',
            read: true,
            write: true,
            role: 'text',
            desc: 'Start time as hh:mm, local time of the household',
            name: 'Start time',
        },
        recurrence: {
            type: 'string',
            read: true,
            write: true,
            role: 'text',
            desc: 'ONCE, DAILY, WEEKDAYS, WEEKENDS or ON_ followed by the days, 0 is Sunday: ON_135 is Monday, Wednesday and Friday',
            name: 'Recurrence',
        },
        duration: {
            type: 'string',
            read: true,
            write: true,
            role: 'text',
            desc: 'How long the alarm plays, hh:mm',
            name: 'Duration',
        },
        volume: {
            type: 'number',
            read: true,
            write: true,
            role: 'level.volume',
            min: 0,
            max: 100,
            name: 'Volume',
        },
        room: {
            type: 'string',
            read: true,
            write: true,
            role: 'text',
            desc: 'Room that plays the alarm; write the name or IP address of another speaker to move the alarm there',
            name: 'Room',
        },
        source: {
            type: 'string',
            read: true,
            write: true,
            role: 'text',
            desc: 'What the alarm plays; write the title of a favorite, a URI or "SONOS Chime"',
            name: 'Source',
        },
        play_mode: {
            type: 'string',
            read: true,
            write: true,
            role: 'text',
            states: {
                NORMAL: 'Normal',
                REPEAT_ALL: 'Repeat all',
                SHUFFLE_NOREPEAT: 'Shuffle',
                SHUFFLE: 'Shuffle and repeat',
            },
            name: 'Play mode',
        },
        include_grouped: {
            type: 'boolean',
            read: true,
            write: true,
            role: 'switch',
            desc: 'The rooms grouped with the room play the alarm too',
            name: 'Include grouped rooms',
        },
        next_start: {
            type: 'number',
            read: true,
            write: false,
            role: 'value.time',
            desc: 'When the alarm rings next, null while it is disabled',
            name: 'Next start',
        },
        delete: {
            type: 'boolean',
            read: false,
            write: true,
            role: 'button',
            name: 'Delete the alarm',
        },
    };
}
