/**
 * Speakers that left their group with the last topology change (#121).
 *
 * A speaker that leaves a group plays nothing anymore, but its states kept the playback of the group:
 * `state_simple` stayed `true` and the title of the group was shown. Its own transport event and the
 * topology event come in any order, and sonos-discovery builds the state of a speaker from the one of
 * its coordinator - while the topology still names the old coordinator, the speaker reports the
 * playback of the group. Once the topology says that a speaker follows itself again, its own state is
 * the right one and has to be read again.
 *
 * @param previous coordinator of every speaker before the change, keyed by the channel name
 * @param current coordinator of every speaker after the change, keyed by the channel name
 * @returns the channel names of the speakers that followed another speaker and follow themselves now
 */
export function speakersLeftGroup(previous: Record<string, string>, current: Record<string, string>): string[] {
    return Object.keys(current).filter(ip => current[ip] === ip && previous[ip] !== undefined && previous[ip] !== ip);
}

/** The part of a speaker that `removeFromGroup` needs */
export interface GroupSpeaker {
    uuid: string;
    channel: string | null;
    coordinator: { uuid: string };
    leaveGroup(): Promise<void>;
}

/**
 * Removes `leaving` from the group of `coordinator` (#464).
 *
 * The speakers are compared by their UUID, not by the object: a backend may hand out another object for
 * the same speaker. If the topology does not show both speakers in one group, a warning is logged and
 * `leaving` leaves its group anyway, the same as writing its own channel into `coordinator`.
 *
 * @param leaving the speaker that shall leave the group
 * @param coordinator the speaker on whose channel `remove_from_group` was written
 * @param warn logs a warning
 * @returns resolves when the speaker left the group
 */
export function removeFromGroup(
    leaving: GroupSpeaker,
    coordinator: GroupSpeaker,
    warn: (text: string) => void,
): Promise<void> {
    if (leaving.coordinator.uuid === coordinator.uuid && leaving.uuid !== coordinator.uuid) {
        return leaving.leaveGroup();
    }

    if (coordinator.coordinator.uuid === leaving.uuid) {
        return coordinator.leaveGroup();
    }

    warn(
        `remove_from_group: ${leaving.channel} (${leaving.uuid}, coordinator ${leaving.coordinator.uuid}) is not in the group of ${coordinator.channel} (${coordinator.uuid}, coordinator ${coordinator.coordinator.uuid}), ${leaving.channel} leaves its group anyway`,
    );
    return leaving.leaveGroup();
}
