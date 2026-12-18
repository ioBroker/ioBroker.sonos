/**
 * The SONOS household a speaker belongs to (#462).
 *
 * With an S1 and an S2 system in the same network, both answer the discovery. Without a fixed
 * household the backends attach to whichever answers first, so the adapter asks the configured
 * speakers for theirs and only attaches to that one.
 */
import { DEVICE_PROPERTIES, soapCall } from './soap';

/**
 * The household out of the answer to `GetHouseholdID`
 *
 * @param xml the SOAP answer
 * @returns null if the answer holds none
 */
export function parseHouseholdId(xml: string): string | null {
    const id = xml.match(/<(?:[\w.-]+:)?CurrentHouseholdID>([^<]*)<\/(?:[\w.-]+:)?CurrentHouseholdID>/i)?.[1].trim();
    return id || null;
}

/**
 * Ask a speaker for its household
 *
 * @param baseUrl `http://<ip>:1400` of the speaker
 * @param timeout ms to wait for the answer
 * @returns null if the speaker cannot be reached or does not tell
 */
export async function getHouseholdId(baseUrl: string, timeout = 3000): Promise<string | null> {
    try {
        return parseHouseholdId(await soapCall(baseUrl, DEVICE_PROPERTIES, 'GetHouseholdID', '', timeout));
    } catch {
        return null;
    }
}
