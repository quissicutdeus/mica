// SPDX-FileCopyrightText: 2025 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomBytes } from 'node:crypto';
import { detectFramework, FrameworkBridge } from '../lib/FrameworkBridge';
import { GENERIC_ERROR_MESSAGE, PlayerFacingError } from '../lib/errors';
import { forgetOnPlayerLoaded, notifyPlayer } from '../lib/shell';
import { ServiceEndpoint } from '../lib/ServiceEndpoint';
import { guardNetEvent, noInput, phoneNumber, phoneNumberFrom } from '../lib/netGuard';
import { s } from '@mica/shared/schema';
import { phoneCallLog } from './PhoneCallLog';
import { phoneForCitizen, deviceForRequest, requireDeviceInHand } from '../lib/deviceIdentity';
import { numberOfPhone, readPhoneIdByNumber } from '../lib/phoneNumbers';
import { syncNumber } from './PhoneNumbers';
import { isAdmin } from './Admin';
import { SEED_CHARACTERS } from '../lib/seed';
import { isBlocked } from './Blocklist';
import {
  lookupLine,
  askLine,
  onLineReleased,
  RING_MAX,
  type RegisteredLine
} from '../lib/numberRegistry';
import { refreshJobLines } from '../lib/jobLines';
import { phoneContract } from '@mica/shared/contracts/phone';
import {
  listenerChannel,
  setSpeaker,
  speakerAvailable,
  speakerCharacterChanged,
  speakerDropped,
  speakerOff,
  speakerReleaseAll,
  tickSpeakers,
  voiceBackend,
  __resetSpeakerphone,
  type SpeakerCalls
} from '../lib/speakerphone';
import { traceOf } from '../lib/sqlErrors';
import { who } from '../lib/who';
import { withoutOwnerKeys } from '../lib/replyShape';
import { isDeviceConfiscated, onDeviceConfiscated } from '../lib/DeviceEnabledState';
import { onPhoneStateChanged } from '../lib/deviceItem';

const EMERGENCY_NUMBER_CONVAR = 'mica_emergency_number';
const DEFAULT_EMERGENCY_NUMBER = '911';

/**
 * The number that always connects (MICA-64), read per call like `Hodlr.ts`'s
 * `tradeMax`/`spreadPct` rather than cached — a server owner changing it with `set` from
 * the console should not need a restart.
 *
 * `phoneNumberFrom` normalises it the same way any dialed number is normalised, so a
 * convar set to `" 911 "` still compares equal to what a player actually dials.
 */
const emergencyNumber = (): string =>
  phoneNumberFrom(GetConvar(EMERGENCY_NUMBER_CONVAR, DEFAULT_EMERGENCY_NUMBER)) ??
  DEFAULT_EMERGENCY_NUMBER;

/** For `GetEmergencyNumber` (`publicApi.ts`) — a dispatch resource's own setup code. */
export const currentEmergencyNumber = (): string => emergencyNumber();

/**
 * micaOS deliberately does not register the emergency number as a line of its own.
 *
 * `registerNumber` (`../lib/numberRegistry`) refuses a number a different owner already
 * holds, and `unregisterNumber` only lets the current owner give it back — so micaOS
 * claiming 911 at boot would permanently lock out the one thing this number exists for: a
 * dispatch resource calling `RegisterNumber('911', …)` to actually answer it. Nothing here
 * needs a line to hold the exemption anyway — `targetPhone === emergencyNumber()` in
 * `placeCall` below grants it directly, whether or not anybody, script or player, is on the
 * number at all.
 */

/**
 * A call a line answered with `ring` (MICA-307), while nobody has picked it up.
 *
 * `ringing` maps each candidate still ringing to their own number, captured when the ring went
 * out: the winner's call-log row belongs on the phone that rang, and a candidate who drops is
 * no longer someone the framework can answer for. Every candidate's `playerCalls` entry points
 * at the call, so `isInCall` and every busy check hold for them, and the first `answer` from
 * any of them sets `target` and empties this map. After that the call is an ordinary
 * player-to-player call; `group` stays only so the winner's row is written on their own phone.
 */
interface RingGroup {
  line: { number: string; label: string };
  ringing: Map<number, string>;
  /** The winner's own number, set by the answer. */
  answererPhone?: string;
}

// Dictionary to track active calls: CallID -> { caller: source, target: source }
interface ActiveCall {
  id: number;
  caller: number; // Source ID
  /**
   * Source ID. Null only on a ringing group call (`group`), which has candidates rather than a
   * target until one of them answers.
   */
  target: number | null;
  callerPhone: string;
  /**
   * The number the caller dialled: for a group call, and for a call a line forwarded, the line's
   * own number. The caller's row records it, so it is the only number of the far end they see.
   */
  targetPhone: string;
  /**
   * The target's own number, when it is not `targetPhone`: a forwarded call's (MICA-474). It only
   * picks the phone the target's row is filed on, and never reaches the caller.
   */
  ringPhone?: string;
  startTime: number;
  /** Set by the `answer` handler. Null means the call never connected. */
  answeredAt: number | null;
  /**
   * The resource whose line answered this call, and so the one `endLineCall` lets end it
   * (MICA-278). Absent on every call a line did not answer, including one it forwarded.
   */
  lineOwner?: string;
  /** Present on a call a line answered with `ring` (MICA-307). */
  group?: RingGroup;
}

/** A group call nobody has answered yet: the only kind with candidates and no target. */
const isRinging = (call: ActiveCall): call is ActiveCall & { group: RingGroup } =>
  call.group !== undefined && call.target === null;

const activeCalls: Record<number, ActiveCall> = {};
const playerCalls: Record<number, number> = {}; // Source -> CallID (Fast lookup)

/**
 * The character each player source carried when it took the key it holds in `playerCalls`
 * (MICA-383), so a character switch ends only a call the previous character took.
 *
 * qbx seats the next character, then awaits a client callback, and only then announces the load
 * (`qbx_core/server/player.lua:1055`, `:1058`, `:1064`). Inside that await the framework names
 * the new character, so they can be rung, or dial; asking the framework at the announcement
 * would name them too, and could not tell their call from the previous character's.
 *
 * Read only while the source holds a key, and every new key a player takes goes through
 * `claimCallKey`, so an entry left behind by a released key is overwritten before it is read
 * again. Cleared on drop; one entry per connected source.
 */
const keyCharacter = new Map<number, string>();

/** Give `src` the key to `callId`, recording who it is now. Not for a line's pseudo-source. */
function claimCallKey(src: number, callId: number): void {
  playerCalls[src] = callId;
  const citizenid = FrameworkBridge.getCitizenId(src);
  if (citizenid) keyCharacter.set(src, citizenid);
  else keyCharacter.delete(src);
}

/**
 * A call id, which is also the call's pma-voice channel. The server puts both parties in it
 * and takes them out (MICA-341); the client never joins one itself. pma-voice's own
 * `pma-voice:setPlayerCall` net event still lets any client ask to join any channel, so
 * `refuseUnplacedJoin` below takes back out anybody who joins a live call's channel without
 * having been put there, and the id staying unguessable (MICA-339) keeps that from being
 * tried blind.
 *
 * 31 bits from `node:crypto`, never 0 (pma-voice's "no call"). Not wider, deliberately: a
 * positive int32 crosses every hop — the server's net event to the client, the pma-voice
 * export, a Lua table key, a state bag — in exactly the encoding the old six-digit ids did,
 * and nothing here can prove a wider one does in game.
 */
const generateCallId = (): number => {
  for (;;) {
    const [a, b, c, d] = randomBytes(4);
    const id = ((a & 0x7f) << 24) | (b << 16) | (c << 8) | d;
    if (id !== 0) return id;
  }
};

/**
 * An id no live call and no reservation holds. Every call is given one through here: two calls
 * on one id would share one voice channel, and the second would overwrite the first in
 * `activeCalls`. For the group re-key a fresh id is also a security property (see
 * `takeGroupCall`), not just a likely-unique key.
 */
const freshCallId = (): number => {
  const held = new Set(Object.values(playerCalls));
  for (;;) {
    const id = generateCallId();
    if (!activeCalls[id] && !held.has(id)) return id;
  }
};

/**
 * Test seam, matching `__resetRateLimits`/`__resetBatteryState`. Both maps are module-scoped
 * and mutated by every handler below, so without this a case that starts, answers or drops a
 * call leaks state into the next one.
 */
export const __resetCalls = (): void => {
  for (const key of Object.keys(activeCalls)) delete activeCalls[Number(key)];
  for (const key of Object.keys(playerCalls)) delete playerCalls[Number(key)];
  keyCharacter.clear();
  nextLineSource = FIRST_LINE_SOURCE;
  __resetSpeakerphone();
};

/**
 * Test seam, read-only: the call held under an id, or undefined. Lets a suite see that a group
 * call answered under a fresh id left nothing under the id its losers were rung with
 * (MICA-307), which no handler can show: every one of them finds a call by its source.
 */
export const __callById = (
  callId: number
): Readonly<{ caller: number; target: number | null }> | undefined => activeCalls[callId];

/**
 * Whether `src` holds a call: ringing, connected, or a line call still waiting on its
 * handler. The same truthiness test `placeCall`'s busy check uses, so the `IsInCall` export
 * and a refused dial can never disagree about one player. Read-only.
 */
export const isInCall = (src: number): boolean => Boolean(playerCalls[src]);

/** Only a connected player has a voice: not the console's caller, not a line's far end. */
const isPlayer = (src: number): boolean => Number.isInteger(src) && src > 0;

/**
 * Put one party in their call's channel, through speakerphone's pma-voice backend (MICA-341),
 * so parties and bystanders move through one backend and one test seam. Not `ready()` —
 * pma-voice stopped, or `voice_enableCalls` off — asks nothing, and the call still connects,
 * as it did when the client's join quietly found no pma-voice. A failure is a line in the
 * log, never a failed call.
 */
function joinVoice(src: number, channel: number): void {
  if (!isPlayer(src) || !voiceBackend().ready()) return;
  try {
    voiceBackend().setCall(src, channel);
  } catch (error) {
    console.error(`[mica] could not put ${src} in call ${channel}.`, traceOf(error));
  }
}

/**
 * Take one player out of whatever call channel they are in — what their client's own
 * `removePlayerFromCall` did on `ended` before MICA-341, a nearby speaker's channel included.
 * When pma-voice cannot be asked, the state bag it would rejoin from on restart is cleared.
 */
function leaveVoice(src: number): void {
  if (!isPlayer(src)) return;
  try {
    if (voiceBackend().ready()) {
      voiceBackend().setCall(src, 0);
      return;
    }
  } catch (error) {
    console.error(`[mica] could not take ${src} out of their call channel.`, traceOf(error));
  }
  try {
    if (voiceBackend().channelOf(src) !== 0) voiceBackend().clearChannel(src);
  } catch {
    // No state bag either; nothing left that could rejoin them.
  }
}

/**
 * Tell one side its call ended, and take them out of the channel. `gone` is a player who has
 * just dropped: still told, as every party is (MICA-232), but left to pma-voice's own
 * `playerDropped`, since asking it to move a departed source recreates the voice state it is
 * deleting.
 */
function endFor(src: number, gone?: number): void {
  notifyParty('mica:client:phone:ended', src);
  if (src !== gone) leaveVoice(src);
}

/**
 * The channel micaOS put `src` in, or 0: a party to an answered call, on that call's id. A
 * ringing call places nobody — its target was told the id in `incoming`, and joining before
 * answering would be listening in on the caller.
 */
const placedChannelOf = (src: number): number => {
  const call = activeCalls[playerCalls[src]];
  if (!call || call.answeredAt === null) return 0;
  return call.caller === src || call.target === src ? call.id : 0;
};

/**
 * Whether `src` may be in `channel`: placed there as a party, or a bystander a speaker
 * brought in to exactly this call — the one they are hearing, and no other.
 */
const mayBeIn = (src: number, channel: number): boolean =>
  placedChannelOf(src) === channel || listenerChannel(src) === channel;

/** One console line per source per minute: a client looping the event must not flood it. */
const REFUSAL_LOG_MS = 60_000;
const refusalLoggedAt = new Map<number, number>();

/**
 * pma-voice's `pma-voice:setPlayerCall` (`server/module/phone.lua`) adds whoever sends it to
 * whatever channel it names, with no check at all — radio has `addChannelCheck`, calls have
 * nothing. A modified client can emit it for a live call's id and hear both parties.
 *
 * micaOS cannot stop pma-voice's handler from running, so this undoes it: if the sender is now
 * in a live call's channel that micaOS did not put them in, they are put back where micaOS
 * did put them — their own call, or the speaker they were hearing — or in no call. Read from the state bag pma-voice has just written rather than
 * from the payload, so a channel spelled in a way JavaScript parses differently from Lua's
 * `tonumber` changes nothing. Checked now, in case pma-voice's handler ran first, and again on
 * the next tick, in case it runs after this one. Channels that are no live call of ours are
 * left alone: another resource's calls are its business.
 *
 * **This narrows the hole to about one server tick per forged join; it does not close it.**
 * Between pma-voice adding the sender and this taking them out, the call's members' clients
 * have been told to route their voices to the sender, so a client looping the event can hear
 * fragments. Only a check inside pma-voice itself, before it adds anybody, makes it zero.
 *
 * Deliberately not behind `guardNetEvent`: its rate limit stops answering once spent, and a
 * client looping the join would then stay in the call. See `lib/netGuard.ts`.
 */
function refuseUnplacedJoin(src: number): void {
  if (!isPlayer(src) || !voiceBackend().ready()) return;
  const channel = voiceBackend().channelOf(src);
  if (channel === 0 || !activeCalls[channel] || mayBeIn(src, channel)) return;
  const at = Date.now();
  if (at - (refusalLoggedAt.get(src) ?? -Infinity) >= REFUSAL_LOG_MS) {
    refusalLoggedAt.set(src, at);
    console.warn(`[mica] ${src} joined call ${channel} through pma-voice without being placed.`);
  }
  try {
    // Back where micaOS put them: their own call, the speaker they were hearing, or nowhere.
    voiceBackend().setCall(src, placedChannelOf(src) || (listenerChannel(src) ?? 0));
  } catch (error) {
    console.error(`[mica] could not take ${src} back out of call ${channel}.`, traceOf(error));
  }
}

onNet('pma-voice:setPlayerCall', () => {
  const src = source;
  refuseUnplacedJoin(src);
  setTimeout(() => refuseUnplacedJoin(src), 0);
});

/**
 * Calls are a service with no table: pure signalling, hand-written `onNet` handlers below.
 * The endpoint carries the one contracted action, `speaker` (MICA-246), and every generic
 * CRUD action is off because there is nothing for one to act on.
 */
const phoneEndpoint = new ServiceEndpoint<never, typeof phoneContract>('phone', null, {
  contract: phoneContract,
  disableGet: true,
  disableCreate: true,
  disableUpdate: true,
  disableDelete: true
});

/**
 * What speakerphone may know about calls (`../lib/speakerphone.ts`).
 *
 * Only an answered call counts, and only one with a player on both ends or the console's test
 * caller: a line's far end is a script with no voice, so a bystander would join a channel
 * with nobody in it to hear. The requester must be a party — `playerCalls` already says so,
 * since it is keyed by the parties' own sources.
 */
const speakerCalls: SpeakerCalls = {
  callOf: (src) => {
    const call = activeCalls[playerCalls[src]];
    if (!call || call.answeredAt === null || call.lineOwner !== undefined) return null;
    return call.caller === src || call.target === src ? call.id : null;
  },
  onCall: (src) => Boolean(playerCalls[src])
};

/** Whether the phones on this call are offered a speaker. Never on a line's call. */
const speakerOffered = (call: ActiveCall): boolean =>
  call.lineOwner === undefined && speakerAvailable();

phoneEndpoint.registerEvent('speaker', async (src, _cbId, data) =>
  setSpeaker(src, data.enabled, speakerCalls)
);

/** Once a second, like `Signal.ts`: who is in earshot changes without anybody tapping. */
const SPEAKER_TICK_MS = 1000;
if (typeof setInterval === 'function') {
  setInterval(() => tickSpeakers(speakerCalls), SPEAKER_TICK_MS);
}

/**
 * Bystanders and parties are in pma-voice channels micaOS put them in; stopping takes them
 * out (MICA-341). Nobody is told `ended`: their phone is going down with this resource.
 */
on('onResourceStop', (stopped: string) => {
  if (stopped !== GetCurrentResourceName()) return;
  speakerReleaseAll();
  for (const call of Object.values(activeCalls)) {
    if (call.answeredAt === null) continue;
    leaveVoice(call.caller);
    // log-identity-ok: a server id, not a player identity
    if (call.target !== null) leaveVoice(call.target);
  }
});

/** A party whose source carries a new character now, and the character who was on the call. */
interface SwitchedSide {
  src: number;
  citizenid: string;
}

/**
 * Writes one call-log row per participant. Called from every path a call can end
 * through — `end` (hangup, decline, or a client-side timeout, which all resolve to
 * the same event) and `playerDropped` — so "missed" always means the same thing
 * regardless of why the target never answered.
 *
 * `switched` is a side whose source now carries a different character (MICA-336): the call is
 * being ended because the next one loaded, so asking the framework who that source is would
 * name the new character and file the previous one's call in their log. That side's row is
 * filed under the character who was on the call, which the switch hands over.
 */
function logCallEnd(call: ActiveCall, switched?: SwitchedSide): void {
  const answered = call.answeredAt !== null;
  const durationSec = answered ? Math.round((Date.now() - call.answeredAt!) / 1000) : 0;

  const citizenOf = (src: number): string | null =>
    src === switched?.src ? switched.citizenid : FrameworkBridge.getCitizenId(src);
  const callerCitizenid = citizenOf(call.caller);
  // A group call nobody answered has no target, and its candidates get no row: it was the
  // line's call, not theirs (MICA-307). Only the caller's outgoing row is written.
  const targetCitizenid = call.target === null ? null : citizenOf(call.target);

  if (callerCitizenid) {
    void logCall(callerCitizenid, call.callerPhone, 'outgoing', call.targetPhone, durationSec);
  }
  if (targetCitizenid) {
    void logCall(
      targetCitizenid,
      // The winner of a group ring, and a forward's target, were rung on their own number, not
      // the line's.
      call.group?.answererPhone ?? call.ringPhone ?? call.targetPhone,
      answered ? 'incoming' : 'missed',
      call.callerPhone,
      durationSec
    );
  }
}

/**
 * One call-log row, on the phone the number was used from (MICA-282).
 *
 * The phone that owns `ownNumber` is the phone the call happened on — the caller dialled from
 * it, the callee was rung on it — so that is where the row belongs, whoever holds it later.
 * A number micaOS has no row for (ESX) falls back to whichever phone the citizen is on. Never
 * throws: a call log that could not be written is a line in the log, not a failed call.
 */
async function logCall(
  citizenid: string,
  ownNumber: string,
  kind: 'incoming' | 'outgoing' | 'missed',
  number: string,
  duration: number
): Promise<void> {
  try {
    const device_id = (await readPhoneIdByNumber(ownNumber)) ?? (await phoneForCitizen(citizenid));
    await phoneCallLog.repo.create({ citizenid, device_id, kind, number, duration });
  } catch (error) {
    console.error(`[mica] could not log a ${kind} call for ${who(citizenid)}.`, traceOf(error));
  }
}

/**
 * Emit to one side of a call, and only if somebody is actually there (MICA-277).
 *
 * A call's two sides are server ids, and two kinds of side are not real players: the
 * console's `CONSOLE_CALLER_SOURCE` (-1) and a line's pseudo-source (-2 and below). FiveM's
 * `emitNet` treats -1 specially — it **broadcasts to every connected client** — so an
 * `ended` addressed to the console caller reached the whole server, and
 * `client/services/Call.ts` acts on `phone:ended` unconditionally: one admin-injected test
 * call, ended normally by its target, dropped every player from whatever call they were on.
 * `accepted` had the same hole, one step earlier, and puts every client into a voice call.
 *
 * Guarded here, at the emit, rather than at each caller, so that nothing that ever ends,
 * answers or fails a call has to remember which negative number is the special one. A line
 * pseudo-source below -1 is not special to `emitNet` — it addresses nobody and is dropped —
 * but it is not a player either, and skipping it is the honest reading of "nobody there".
 */
const notifyParty = (event: string, src: number, payload?: unknown): void => {
  if (!Number.isInteger(src) || src <= 0) return;
  if (payload === undefined) emitNet(event, src);
  // No push carries a citizenid or a phone id (MICA-433).
  else emitNet(event, src, withoutOwnerKeys(payload));
};

/**
 * Tell both real parties, log it, and clear both maps.
 *
 * **Both, including whoever ended it** (MICA-232). The side that ends a call is not always a
 * client that has already torn itself down: a battery dying sends `phone:end` from
 * `client/services/Battery.ts` with the call UI and the voice channel still up, and an
 * answer racing a hang-up can leave the ender's client believing it connected. Skipping the
 * ender left its call flag and its pma-voice channel on in both cases. The client's `ended`
 * handler is idempotent, so a second teardown costs nothing; `notifyParty` still skips the
 * console's and a line's negative sources, which are nobody.
 */
function endActiveCall(callId: number, gone?: number, switched?: SwitchedSide): void {
  const call = activeCalls[callId];
  if (!call) return;

  // Every candidate still ringing is told and let go too (MICA-307). Empty once answered.
  const ringing = call.group ? [...call.group.ringing.keys()] : [];
  for (const candidate of ringing) endFor(candidate, gone);

  // Out of the channel as well as told (MICA-341): the server put them in, the server takes
  // them out, whichever end path brought us here.
  endFor(call.caller, gone);
  // log-identity-ok: a server id, not a player identity
  if (call.target !== null) endFor(call.target, gone);

  // Before the maps are cleared, so nobody is left in a channel the call has already left.
  speakerOff(call.caller);
  if (call.target !== null) speakerOff(call.target);

  logCallEnd(call, switched);

  for (const candidate of ringing) releaseCandidateKey(candidate, callId);
  delete playerCalls[call.caller];
  if (call.target !== null) delete playerCalls[call.target];
  delete activeCalls[callId];
}

/**
 * Clear a candidate's key, but only while it still points at this call. A candidate's key is
 * set when the ring goes out and nothing else can claim it while they ring, so the guard is
 * belt and braces against a key that a future path reassigns.
 */
function releaseCandidateKey(candidate: number, callId: number): void {
  if (playerCalls[candidate] === callId) delete playerCalls[candidate];
}

/**
 * One candidate leaves a ringing group call: declined, timed out on their phone, or dropped —
 * all three arrive as `phone:end` or `playerDropped` from that source (MICA-307). Only they are
 * let go and told `ended`. The last to leave ends the call as a single target declining does:
 * the caller is told, and logs the outgoing row to the line's number.
 */
function releaseCandidate(
  call: ActiveCall & { group: RingGroup },
  candidate: number,
  gone?: number
): void {
  call.group.ringing.delete(candidate);
  releaseCandidateKey(candidate, call.id);
  endFor(candidate, gone);
  if (call.group.ringing.size === 0) endActiveCall(call.id, gone);
}

/**
 * `micacall` support (MICA-55): a synthetic source nothing real ever holds, so an
 * injected call's "caller" can never collide with an actual connected player. Recognizable
 * on sight in a console dump, too.
 */
const CONSOLE_CALLER_SOURCE = -1;

/**
 * The far end of a line call gets its own negative source, one per call.
 *
 * `playerCalls` is keyed by source, so every live call needs a key nothing else is using.
 * `CONSOLE_CALLER_SOURCE` is a single sentinel and cannot serve: two players talking to one
 * taxi line at once would share the key, and ending either call would delete the other's
 * entry from under it. Counting down from -2 leaves -1 to the console and hands out a fresh
 * key per call. Every behaviour a negative source already has still holds — `getCitizenId`
 * answers null, so `logCallEnd` writes no row for this side, and `notifyParty` sends nothing
 * to it. That last part is where the two negative kinds differ, and it is the reason the
 * guard exists: `-1` is the one negative source `emitNet` treats as "everyone" (MICA-277),
 * where a line's pseudo-source merely addresses nobody. The keying is the same; the emit is
 * not, and `notifyParty` is what makes both read as "nobody there".
 */
const FIRST_LINE_SOURCE = -2;
let nextLineSource = FIRST_LINE_SOURCE;
const allocateLineSource = (): number => nextLineSource--;

/**
 * Ring `targetSrc` from `callerPhone` with no real caller behind it. Everything past this
 * point is the genuine client/server path — NUI focus, the `callStatus` messages, the
 * pma-voice join on answer — with only the peer faked. `logCallEnd` already skips writing
 * a caller-side row for a source with no citizenid behind it, so ending this call logs
 * correctly on the target's side alone.
 *
 * Answers the call id, or why nothing rang: `'busy'` for a target already on a call, and
 * `'unreachable'` for one with no phone they may use (`phoneUsable`, MICA-474). Never through
 * `failUnreachable`: the caller here is `CONSOLE_CALLER_SOURCE`, and its toast and `failed` push
 * would go to every client (MICA-277). The admin ringing themselves is told by `micacall`.
 */
export function injectIncomingCall(
  targetSrc: number,
  callerPhone: string
): number | 'busy' | 'unreachable' {
  if (playerCalls[targetSrc]) return 'busy';
  if (!phoneUsable(targetSrc)) return 'unreachable';

  const callId = freshCallId();
  const call: ActiveCall = {
    id: callId,
    caller: CONSOLE_CALLER_SOURCE,
    target: targetSrc,
    callerPhone,
    // Only picks the phone the target's row is filed on. There is no caller to show it to.
    targetPhone: FrameworkBridge.getPlayerPhone(targetSrc) ?? '',
    startTime: Date.now(),
    answeredAt: null
  };

  activeCalls[callId] = call;
  claimCallKey(targetSrc, callId);
  emitNet('mica:client:phone:incoming', targetSrc, { from: callerPhone, callId });
  return callId;
}

/**
 * Drop whatever `src` holds — an established call, or a reservation with no call behind it.
 *
 * `connectLineCall` claims `playerCalls[src]` before it awaits a handler owned by another
 * resource, so for up to `HANDLER_TIMEOUT_MS` a source can hold a key whose `ActiveCall`
 * does not exist yet. Releasing that key is also how a caller who hangs up mid-ring tells
 * that path to abandon the call, since it re-checks the key before connecting.
 * `endActiveCall` cannot do this on its own: it is keyed by call id and returns early when
 * no call answers to it, which would leave the reservation held until the resource stopped.
 *
 * Returns whether anything was held. `switched` is passed through to `logCallEnd`.
 *
 * A reservation released by a character switch resets the phone's dialler (MICA-346). The
 * dial was waiting on a line's handler, or on the number of the player a line forwarded to,
 * and the path that would have told the phone sees its key gone and stands down silently. A
 * hang-up needs no reset, since the phone that hung up is already idle.
 */
function releaseCallFor(src: number, gone?: number, switched?: SwitchedSide): boolean {
  const callId = playerCalls[src];
  if (!callId) return false;

  const call = activeCalls[callId];
  if (!call) {
    delete playerCalls[src];
    if (switched) emitNet('mica:client:phone:failed', src);
    return true;
  }

  // A candidate on a ringing group call takes only themselves out; the caller ends it all.
  if (isRinging(call) && call.group.ringing.has(src)) {
    releaseCandidate(call, src, gone);
    return true;
  }

  endActiveCall(callId, gone, switched);
  return true;
}

/** Force-end whatever call `targetSrc` is on, without going through their client at all. */
export function endActiveCallFor(targetSrc: number): boolean {
  return releaseCallFor(targetSrc);
}

/** What `endLineCall` did. `no_such_call` covers a call that is not a line's at all. */
export type EndLineCallResult = 'ended' | 'no_such_call' | 'not_owner';

/**
 * Hang up a call a line answered, for the resource that owns the line (MICA-278).
 *
 * Keyed by the `callId` the line's `onCall` handler was given, which is the id the call
 * keeps once accepted. Owned by the resource recorded on the call when it was accepted, not
 * by whoever holds the number now — a released line has already taken its calls down with it
 * (`onLineReleased`), so the two agree today, but the recorded owner cannot drift.
 *
 * A player-to-player call, the console's test call, a forwarded call (a new call between two
 * players, not the line's) and a line call still waiting on its handler are all
 * `no_such_call`: none of them is a call a line answered. Another resource's line call is
 * `not_owner`. Both parties are told `ended` through `endActiveCall`, which skips the line's
 * pseudo-source.
 */
export function endLineCall(callId: unknown, owner: string): EndLineCallResult {
  if (typeof callId !== 'number' || !Number.isInteger(callId)) return 'no_such_call';
  const call = activeCalls[callId];
  if (!call || call.lineOwner === undefined) return 'no_such_call';
  if (call.lineOwner !== owner) return 'not_owner';

  endActiveCall(call.id);
  return 'ended';
}

/**
 * The one failure shape a blocked call and a genuinely unreachable number must share
 * (MICA-64) — a blocked caller must not be able to tell the two apart, including by
 * watching their own Recents. Before this existed, "nobody holds that number" logged a
 * call-log row (MICA-95's own fix) while a blocked call logged nothing at all, which
 * would have been exactly the tell a "does not confirm the block" caller is promised not
 * to get: dial a made-up number and a real blocked one, and only one leaves a row.
 */
function failUnreachable(src: number, callerPhone: string, targetPhone: string): void {
  const callerCitizenid = FrameworkBridge.getCitizenId(src);
  if (callerCitizenid) {
    void logCall(callerCitizenid, callerPhone, 'outgoing', targetPhone, 0);
  }

  // Issued before the `failed` push, which is what sends the caller's phone back to idle
  // and makes it refetch the log, so the row is already on its way by then.
  notifyPlayer(src, {
    type: 'error',
    message: 'Number unavailable',
    key: 'server.phone.numberUnavailable'
  });
  emitNet('mica:client:phone:failed', src);
}

/**
 * What `placeCall` actually did, for a caller that needs to know.
 *
 * Named for what happened to the call, not for which branch fired. `'placed'` is the call
 * ringing or connected; `'unreachable'` and `'busy'` are the two refusals the caller's own
 * phone was told about (toast, reset event, and for unreachable a call-log row); the last
 * two are the silent early returns, where nothing happened and nothing told anyone.
 * `'caller_has_no_phone'` also covers a phone in hand with no number of its own, and a
 * character switch during the dial (MICA-346). A dial the player made (`dialled`, from the
 * `start` handler) is the exception to the silence: it is told why, and a phone a switch took
 * the dial from is reset without a toast.
 *
 * `'unreachable'` is one value on purpose (MICA-64): a number nobody holds, a blocked
 * caller, and a line that rejected or went away all arrive here as the same word, after the
 * same work, so `CreateCall` (`publicApi.ts`) hands nothing to a script that the caller's
 * own phone does not already show. Before MICA-276 every one of these was `'placed'`, and
 * a dispatch resource could not tell a connected call from one that had already failed.
 */
export type PlaceCallResult =
  'placed' | 'unreachable' | 'busy' | 'caller_has_no_phone' | 'invalid_target';

/**
 * Whether `src` has a phone they may use: one in hand, where this server requires an item
 * (MICA-339), and not confiscated by the server's `SetPhoneEnabled` (MICA-474). The count is
 * the one `ServiceEndpoint` holds a request to, and open wherever that is — no item gate,
 * standalone, an inventory that cannot count. Any copy is the holder's own phone (MICA-438).
 *
 * Asked of the target of every ring (`placeCall`, `ringGroup`, `injectIncomingCall`) and of
 * whoever answers. A ring fails like an unreachable number; it used to go out, and the client
 * refused to raise the phone (MICA-467) while the caller heard it ring on.
 *
 * Synchronous, so a ring site asks it after its last await, with nothing between the answer and
 * the ring, and the `answer` handler asks it without giving up the ordering that keeps two
 * answers from both winning a group call.
 */
const phoneUsable = (src: number): boolean => {
  if (isDeviceConfiscated(src, 'phone')) return false;
  const player = FrameworkBridge.getPlayer(src);
  if (!player) return false;
  try {
    requireDeviceInHand(player, 'phone');
    return true;
  } catch (error) {
    if (!(error instanceof PlayerFacingError)) {
      console.error(`[mica] could not check whether source ${src} holds a phone.`, traceOf(error));
    }
    return false;
  }
};

/**
 * What `numberInHandOf` found, and why when it found no number: a dial the player made
 * themselves is told which (`tellCallerWhy`).
 */
type NumberInHand =
  | { kind: 'number'; number: string; citizenid: string }
  /** A phone in hand with no number of its own (MICA-346). */
  | { kind: 'noNumber' }
  /**
   * No phone in hand: the resolver's own refusal, which is the phone's `notHeld`. A phone
   * `SetPhoneEnabled` confiscated is refused the same way (MICA-474).
   */
  | { kind: 'notHeld'; message: string }
  /** A resolve or a read that threw, and is in the log. */
  | { kind: 'failed' }
  /** Nobody to answer for: no character, or a different one by the time it was read. */
  | { kind: 'switched' };

/** `services/Devices.ts`'s refusal for a player holding no phone, word for word. */
const PHONE_NOT_HELD = 'You are not holding a phone.';

/**
 * The number of the phone in `src`'s hand (MICA-339, MICA-346). It is what a call from them
 * shows, and what a line's `forward` rings them on.
 *
 * First the phone in their hand, through the same resolver a device-owned request uses. On a
 * server that gates on an item, a player holding none is refused here, however their client got
 * the dial out. Then **that phone's own number**, by `numberOfPhone`. It never uses the
 * framework's `charinfo.phone` on qb or standalone. That field is a mirror the sync writes back
 * only while a phone is held, so it can lag the number micaOS settled; before MICA-438 it named
 * the main phone of a player who had just picked up a burner, and a caller id read from it
 * named somebody else's phone.
 *
 * **Asked again who is on the source once the number is read** (MICA-336). `numberOfPhone` can
 * await a whole sync, and a character switch keeps the source. A call placed after one would
 * put the next character on the line under the previous one's number.
 *
 * Fails closed: a resolve or a read that throws is a call not placed, and a line in the log.
 */
async function numberInHandOf(src: number): Promise<NumberInHand> {
  const player = FrameworkBridge.getPlayer(src);
  if (!player?.citizenid) return { kind: 'switched' };
  let number: string | null;
  try {
    const deviceId = await deviceForRequest(src, player.citizenid, 'phone');
    number = await numberOfPhone(deviceId, player, {
      framework: detectFramework(),
      sync: syncNumber
    });
  } catch (error) {
    // The phone's resolver refuses only one way: `notHeld`, for a player holding no phone.
    if (error instanceof PlayerFacingError) return { kind: 'notHeld', message: error.message };
    console.error(
      `[mica] could not read the number of the phone ${who(player.citizenid)} holds.`,
      traceOf(error)
    );
    return { kind: 'failed' };
  }
  if (FrameworkBridge.getPlayer(src)?.citizenid !== player.citizenid) return { kind: 'switched' };
  // Confiscated by `SetPhoneEnabled` (MICA-474): refused as a phone not in hand is, in the same
  // words. Asked after the reads, not before them, so a forward to a confiscated player costs
  // what one to a player who blocked the caller does.
  if (isDeviceConfiscated(src, 'phone')) return { kind: 'notHeld', message: PHONE_NOT_HELD };
  return number ? { kind: 'number', number, citizenid: player.citizenid } : { kind: 'noNumber' };
}

/**
 * Tell a player whose own dial was refused on their side why, and reset their dialler.
 *
 * Only a dial from the player's phone asks for this. `CreateCall` answers its script with the
 * result, and a line's `forward` turns the refusal into its own unreachable.
 *
 * A source that now carries a different character gets no toast: the dial was not theirs. Its
 * phone is still on the dialling screen, though, and nothing else will reset it. The switch's
 * own teardown (`releaseCallFor`) finds no call to end, because none was claimed yet.
 */
function tellCallerWhy(src: number, why: Exclude<NumberInHand, { kind: 'number' }>): void {
  if (why.kind === 'noNumber') {
    notifyPlayer(src, {
      type: 'error',
      message: 'This phone has no number yet.',
      key: 'server.phone.noNumber'
    });
  } else if (why.kind === 'notHeld') {
    notifyPlayer(src, { type: 'error', message: why.message, key: 'server.phone.notHeld' });
  } else if (why.kind === 'failed') {
    notifyPlayer(src, { type: 'error', message: GENERIC_ERROR_MESSAGE, key: 'server.generic' });
  }
  emitNet('mica:client:phone:failed', src);
}

/**
 * Place a call from `src` to a dialed number, whatever placed it.
 *
 * Extracted from the `start` handler so `phone:start` and the `CreateCall` export share one
 * body rather than one of them growing its own subtly different rules — the whole point of
 * §2.9 being enforced here is that there is exactly one place a call can be set up. The
 * `onNet` handler ignores the return value, since a client that dialed badly already sees
 * nothing happen; `CreateCall` cannot afford to, since its caller gets no such visual cue.
 * `dialled` is the `onNet` handler's: a refusal on the caller's own side (no phone, no number)
 * is told to them there, where nothing else would (MICA-346).
 */
export async function placeCall(
  src: number,
  rawTarget: unknown,
  dialled = false
): Promise<PlaceCallResult> {
  // Typed and bounded before it reaches `getPlayerByPhone`, which belongs to the
  // framework rather than to us. Not injection — an unbounded or non-string value
  // reaching somebody else's lookup.
  const targetPhone = phoneNumberFrom(rawTarget);
  if (!targetPhone) return 'invalid_target';
  return placeCallTo(src, { number: targetPhone }, dialled);
}

/**
 * Who a call is for: a number the caller dialled, or the player a line forwarded it to
 * (MICA-474). A forward rings the forward target's own number, or nobody when they have no
 * phone to ring on (`null`), and shows the caller only `forwardedFrom`, the line's number.
 */
type CallTarget = { number: string } | { number: string | null; forwardedFrom: string };

/**
 * `placeCall` past its input check, and a line's forward, which re-enters here (MICA-474).
 *
 * `targetPhone` is what the caller dialled, and the only number of the far end they are ever
 * told: in a refusal, in their row, and as the call's own `targetPhone`. For a forward it is the
 * line's, whether the forward target has no phone, blocked the caller, or had it confiscated —
 * three refusals the caller must not tell apart (MICA-64), and a number of the forward target's
 * that is theirs, not the caller's to learn. A forward with nobody to ring still takes every
 * await below. Only the read of the forward target's own number, before this, can differ: a
 * player holding no phone is refused by the item count, without the number read the others make.
 */
async function placeCallTo(
  src: number,
  target: CallTarget,
  dialled: boolean
): Promise<PlaceCallResult> {
  const forwardedFrom = 'forwardedFrom' in target ? target.forwardedFrom : undefined;
  const forwarded = forwardedFrom !== undefined;
  const ringPhone = target.number;
  // A dialled number is always a number; only a forward can have nobody to ring.
  const targetPhone = forwardedFrom ?? ringPhone ?? '';

  const caller = await numberInHandOf(src);
  if (caller.kind !== 'number') {
    if (dialled) tellCallerWhy(src, caller);
    return 'caller_has_no_phone';
  }
  const callerPhone = caller.number;

  // A character always wins over a registered line, so a number the framework later
  // issues to a real player stops reaching the script rather than intercepting them.
  const targetPlayer = ringPhone ? FrameworkBridge.getPlayerByPhone(ringPhone) : null;
  const targetSrc = targetPlayer?.source || null;
  // A number nobody answers for may be a job line the owner has just `set` (MICA-307): look
  // at the convar once more before the lookup, so the first call after the change reaches it.
  // A forward is never a line's: it was one, and this is where it sent the call.
  if (!forwarded && !targetSrc && !lookupLine(targetPhone)) refreshJobLines();
  const line = forwarded || targetSrc ? undefined : lookupLine(targetPhone);

  /**
   * A blocked call fails exactly like an unreachable one (MICA-64) — same message, same
   * call-log row, same client event — so the caller learns nothing about *why* it failed.
   *
   * This check runs unconditionally, even when `targetPlayer` doesn't exist, rather than
   * only in the reachable branch: awaiting `isBlocked` is a real DB round trip, so gating
   * it behind "does a player hold this number" would let a caller distinguish "real
   * number" from "made up" purely by response time, regardless of what the two failure
   * paths return (Wolffe's review, MICA-64). Passing a citizenid that can never match a
   * row (`''` when there's no target) keeps the query's cost identical either way while
   * still always resolving to `false` for an unreachable number.
   *
   * The one **unblockable** target is the configured emergency number, whoever is answering
   * it — normally a *player* (a dispatcher on 911), which is why this is a number test and not
   * a line test. It skips the check entirely rather than calling `isBlocked` and having the
   * answer not matter, so a blocked emergency number, however that arose, is never asked about.
   *
   * A line's `blockable` does not enter into it (MICA-278). The question asked here is
   * whether the *target* blocked the *caller*, and a line blocks nobody: blocking a line means
   * a player blocking the line's number, which refuses what the line sends *them* — its texts,
   * in `Messages.deliverToParticipants`. A line never places a call, so that has no call half.
   * A line target therefore asks about `''` and matches nothing, and asks anyway, because the
   * query is what keeps a registered number costing the same to dial as a made-up one before
   * the line's handler runs. (The handler's own latency still shows — see `connectLineCall`.)
   *
   * There is nothing to bypass for DND or signal — neither has ever gated a call here; DND
   * only suppresses a *notification* (`web/src/shell/state/notificationPolicy.ts`) and
   * signal has never refused one on this file's own evidence — so "connects regardless of
   * them" already holds for every call, unblockable or not.
   */
  // The number rung, or the number the caller dialled: a line on the emergency number that
  // forwards to a dispatcher is still the emergency number to its caller, and a dispatcher who
  // blocked them must not refuse the call (MICA-474, the ruling above).
  const emergency = emergencyNumber();
  const unblockable = ringPhone === emergency || forwardedFrom === emergency;

  const blocked = !unblockable && (await isBlocked(targetPlayer?.citizenid ?? '', callerPhone));

  // The last await before the call is claimed. A character switch inside it would put the next
  // character on the line under this one's number (MICA-336), so the dial is dropped. A dial
  // from the phone still has its dialler reset, with no toast (`tellCallerWhy`).
  if (FrameworkBridge.getPlayer(src)?.citizenid !== caller.citizenid) {
    if (dialled) tellCallerWhy(src, { kind: 'switched' });
    return 'caller_has_no_phone';
  }
  // And a phone taken inside it (MICA-477 review): the call holds no key yet, so the
  // confiscation's teardown found nothing to end, and the ring would go out from a phone the
  // caller no longer has. Refused as `numberInHandOf` refuses one taken before the dial.
  if (!phoneUsable(src)) {
    if (dialled) tellCallerWhy(src, { kind: 'notHeld', message: PHONE_NOT_HELD });
    return 'caller_has_no_phone';
  }

  // A line is never refused by that answer, only timed by it — see above.
  if (!targetSrc && line) {
    return connectLineCall(src, callerPhone, targetPhone, line);
  }

  // One word for both, deliberately — see `PlaceCallResult`. The `isBlocked` await above
  // has already happened on every path, so the return value adds no timing to what the
  // caller's phone was told.
  //
  // A target with no phone they may use is the third (MICA-474): none in hand, or confiscated.
  // Asked here, after the last await, so nothing runs between the answer and the ring; and
  // before the busy checks, so "Line busy" never tells a caller that somebody holds the number.
  // The emergency number is not exempt: its answer would be refused (`phoneUsable`) anyway.
  if (!targetSrc || blocked || !phoneUsable(targetSrc)) {
    failUnreachable(src, callerPhone, targetPhone);
    return 'unreachable';
  }

  // A forward's target already on a call, or the caller themselves, fails as every other forward
  // failure does (MICA-474). "Line busy" would tell any caller whether the staff behind a line
  // are on duty, which `ringGroup` declines to say for the same reason. A number dialled
  // directly still says busy: its caller already knows whose number it is.
  if (forwarded && (targetSrc === src || playerCalls[targetSrc] || playerCalls[src])) {
    failUnreachable(src, callerPhone, targetPhone);
    return 'unreachable';
  }

  if (targetSrc === src) {
    notifyPlayer(src, { type: 'error', message: 'Busy', key: 'server.phone.busy' });
    emitNet('mica:client:phone:failed', src);
    return 'busy';
  }

  if (playerCalls[targetSrc] || playerCalls[src]) {
    notifyPlayer(src, { type: 'error', message: 'Line busy', key: 'server.phone.lineBusy' });
    emitNet('mica:client:phone:failed', src);
    return 'busy';
  }

  const callId = freshCallId();
  const call: ActiveCall = {
    id: callId,
    caller: src,
    target: targetSrc,
    callerPhone,
    targetPhone,
    // Rung by it, so a forward's own number is here; the caller's row records `targetPhone`.
    ...(forwarded && ringPhone ? { ringPhone } : {}),
    startTime: Date.now(),
    answeredAt: null
  };

  activeCalls[callId] = call;
  claimCallKey(src, callId);
  claimCallKey(targetSrc, callId);

  // Notify receiving player
  emitNet('mica:client:phone:incoming', targetSrc, {
    from: callerPhone,
    callId: callId
  });
  return 'placed';
}

/**
 * Ring a script-owned line and act on its verdict.
 *
 * `accept` connects through the same `accepted` event a player answering emits, so the
 * caller's UI shows a connected call — there is no second client on the other end, so
 * nothing joins pma-voice and the script is expected to be doing the talking some other
 * way. `forward` instead re-enters `placeCall` at a real player's own number, which is what
 * keeps voice, blocking and call logging identical to a call dialed directly.
 */
async function connectLineCall(
  src: number,
  callerPhone: string,
  targetPhone: string,
  line: RegisteredLine
): Promise<PlaceCallResult> {
  if (playerCalls[src]) {
    notifyPlayer(src, { type: 'error', message: 'Line busy', key: 'server.phone.lineBusy' });
    emitNet('mica:client:phone:failed', src);
    return 'busy';
  }

  const callId = freshCallId();

  // Claim the caller's key *before* awaiting a handler that belongs to another resource and
  // may take up to `HANDLER_TIMEOUT_MS` — a window whose length that resource controls. Read
  // without claiming, a second `start` inside it passes the busy check too, and its call
  // overwrites this key, orphaning an `ActiveCall` that neither `end` nor `playerDropped`
  // can reach again. Every path out of here below either connects on this key or releases it.
  claimCallKey(src, callId);

  const verdict = await askLine(line, { from: callerPhone, source: src, callId });

  // The caller hung up or dropped while the handler was thinking: `releaseCallFor` took the
  // key back (or a newer call of theirs owns it now), so there is nobody left to connect and
  // nothing of ours to release. `'placed'` is the honest word: the call went out and the
  // caller, not micaOS, decided how it ended — the same as hanging up on a ringing player.
  if (playerCalls[src] !== callId) return 'placed';

  // The *line* can also go away inside that same window: `releaseResource` sweeps the numbers
  // a stopping resource held, and the `onLineReleased` hook below only reaches calls that
  // already exist — this one does not yet, so the sweep cannot see it. Connecting anyway
  // would leave the caller on a silent call whose far end is a dead function ref, endable
  // only by their own hangup. Compared by identity rather than presence, because a
  // re-registration inside the window is a different line and this verdict is not its answer.
  if (lookupLine(targetPhone) !== line) {
    delete playerCalls[src];
    failUnreachable(src, callerPhone, targetPhone);
    return 'unreachable';
  }

  // A forward re-dials the target by their own number, which cannot land back here: a number a
  // character holds is refused at registration and loses to the player lookup on every call,
  // so `placeCallTo` resolves it down the player path.
  //
  // Several things leave that re-dial nobody to ring, and none is hypothetical: a `source`
  // nobody is connected on; a connected player whose `phone` is null, which is an ordinary ESX
  // shape rather than a broken one; a player holding no phone, or a confiscated one (MICA-474);
  // and a phone with no number of its own (MICA-346). Each re-dials nobody, and fails there as a
  // block or a confiscation does (MICA-474): after the same awaits, with the line's number in the
  // caller's row and never the forward target's. Before MICA-474 it failed here, early and on the
  // line's number, while a block failed in the re-dial on the target's own number — so the
  // caller's Recents told the cases apart, and named the number behind the line.
  if (verdict.action === 'forward') {
    // The number of the phone in their hand, which is the phone the forward rings and their row
    // is filed on. The framework's number named their main phone for a player who had just
    // picked up a burner (MICA-346). It never reaches the caller.
    const forwardTo = await numberInHandOf(verdict.source);
    // The caller hung up, dropped or switched character while that was read: a switch releases
    // the call too (MICA-336). Either way there is nobody left to forward.
    if (playerCalls[src] !== callId) return 'placed';
    const dialler = FrameworkBridge.getPlayer(src)?.citizenid;
    // Released before re-entering, or `placeCallTo`'s own busy check would refuse the caller
    // the call this line just asked for.
    delete playerCalls[src];
    const redial = await placeCallTo(
      src,
      {
        number: forwardTo.kind === 'number' ? forwardTo.number : null,
        forwardedFrom: targetPhone
      },
      false
    );
    // The caller's own phone went from under the re-dial; it is told nothing there (`dialled`
    // is false), so it is told here.
    if (redial === 'caller_has_no_phone') {
      // Switched out during the re-dial: the next character on the source gets no toast and
      // no call-log row for a call that was not theirs, only the reset its phone still needs.
      if (FrameworkBridge.getPlayer(src)?.citizenid !== dialler) {
        emitNet('mica:client:phone:failed', src);
        return 'caller_has_no_phone';
      }
      failUnreachable(src, callerPhone, targetPhone);
      return 'unreachable';
    }
    return redial;
  }

  if (verdict.action === 'ring') {
    return ringGroup(src, callerPhone, targetPhone, line, callId, verdict.sources, verdict.max);
  }

  // `askLine` answers `reject` for a handler that throws, hangs or returns nonsense, so a
  // broken integration produces the same *content* as a number nobody holds: same message,
  // same call-log row, same client event (MICA-64's shape). Not the same timing, though — a
  // number nobody holds fails on the spot, while a line's rejection waits on somebody else's
  // handler and can take up to `HANDLER_TIMEOUT_MS`. So a line's existence stays detectable
  // by a caller with a stopwatch; only the content half of that guarantee holds here.
  if (verdict.action !== 'accept') {
    delete playerCalls[src];
    failUnreachable(src, callerPhone, targetPhone);
    return 'unreachable';
  }

  const lineSource = allocateLineSource();
  activeCalls[callId] = {
    id: callId,
    caller: src,
    target: lineSource,
    callerPhone,
    targetPhone,
    startTime: Date.now(),
    // Answered on the spot: the handler already said yes, so there is no ringing state a
    // second client would otherwise have to leave.
    answeredAt: Date.now(),
    lineOwner: line.owner
  };
  // `playerCalls[src]` is already this call — claimed before the await above.
  playerCalls[lineSource] = callId;

  // A channel with only the caller in it, as the client's own join on `accepted` made: the
  // line's far end is a script with no voice (MICA-341 moved the join, not what it joins).
  joinVoice(src, callId);
  emitNet('mica:client:phone:accepted', src, { callId, speaker: false });
  return 'placed';
}

/**
 * Ring every player a line named, and let the first to answer take the call (MICA-307).
 *
 * Runs after `askLine`'s await and the two re-checks after it, so the caller's reservation is
 * still `callId`. Candidates are judged here, after the await, rather than by the handler: one
 * who started a call of their own inside the handler's window is already in `playerCalls` and
 * is skipped like any other busy player. The caller is never their own candidate, and a source
 * with no phone number, or no phone they may use (`phoneUsable`), cannot be rung. Only then is
 * the list cut to `max` (never more than `RING_MAX`), in the order given, so free staff are never
 * hidden behind busy ones. Nobody left fails exactly like an unreachable number (MICA-64's
 * shape), with no new word for "everybody was busy" — a "Line busy" here would tell any caller
 * whether staff are on duty.
 *
 * The caller is told nothing until somebody answers, as when ringing one player.
 */
function ringGroup(
  src: number,
  callerPhone: string,
  targetPhone: string,
  line: RegisteredLine,
  callId: number,
  sources: readonly number[],
  max: number | undefined
): PlaceCallResult {
  const limit = Math.min(max ?? RING_MAX, RING_MAX);
  const ringing = new Map<number, string>();
  for (const candidate of sources) {
    if (ringing.size >= limit) break;
    if (candidate === src || playerCalls[candidate]) continue;
    // The framework's number, which on qb can still name the main phone of a candidate who
    // has just picked up a burner. It is read here anyway because it reaches nobody: it only
    // picks the phone the winner's incoming row is filed on. The caller's own row records
    // the line's number (MICA-346). An await here would split this check from the claim below.
    const phone = FrameworkBridge.getPlayerPhone(candidate);
    if (!phone || !phoneUsable(candidate)) continue;
    ringing.set(candidate, phone);
  }

  if (ringing.size === 0) {
    delete playerCalls[src];
    failUnreachable(src, callerPhone, targetPhone);
    return 'unreachable';
  }

  const lineInfo = { number: line.number, label: line.label ?? line.number };
  activeCalls[callId] = {
    id: callId,
    caller: src,
    target: null,
    callerPhone,
    targetPhone,
    startTime: Date.now(),
    answeredAt: null,
    // No `lineOwner`: once answered this is a call between two players, so it is offered a
    // speaker and `endLineCall` answers `no_such_call` for it, as for a forwarded call.
    group: { line: lineInfo, ringing }
  };
  // `playerCalls[src]` is already this call — claimed before the await in `connectLineCall`.
  for (const candidate of ringing.keys()) {
    claimCallKey(candidate, callId);
    // `line` is new and optional: a client that does not read it shows an ordinary call.
    notifyParty('mica:client:phone:incoming', candidate, {
      from: callerPhone,
      callId,
      line: lineInfo
    });
  }
  return 'placed';
}

/**
 * A line that goes away takes its live calls with it.
 *
 * Registered from here rather than called from `numberRegistry.ts` because `lib/` must not
 * import `services/`. Without it a caller connected to a stopped resource is left on a call
 * whose far end is a dead function ref and which only their own hangup can end.
 */
onLineReleased((number: string) => {
  for (const call of Object.values(activeCalls)) {
    // `targetPhone` alone over-matches: a player-to-player call stores the dialled number in
    // the same field, so a number the framework has since reassigned to a real character
    // would see that call torn down too. Only a line call has a line pseudo-source on the
    // far end, and `FIRST_LINE_SOURCE` is the highest of those.
    if (call.targetPhone === number && call.target !== null && call.target <= FIRST_LINE_SOURCE) {
      endActiveCall(call.id);
    }
    // A group call still ringing is the line's too, and goes with it (MICA-307). Once answered
    // it is a call between two players and stays up, as a forwarded call does.
    if (isRinging(call) && call.group.line.number === number) {
      endActiveCall(call.id);
    }
  }
});

/** The dialled number, and nothing else (MICA-210). */
const START_INPUT = s.tuple([phoneNumber]);

onNet('mica:server:phone:start', async (...args: unknown[]) => {
  // Rate limit, parse and authenticate, in the order `ServiceEndpoint` uses. Raw `onNet`
  // handlers got none of the three until this; see `lib/netGuard.ts`.
  const guarded = guardNetEvent('phone', 'start', START_INPUT, args);
  if (!guarded) return;
  const [target] = guarded.input;
  const src = source;

  // Dialled by the player, so a refusal on their own side tells them why (MICA-346).
  await placeCall(src, target, true);
});

onNet('mica:server:phone:answer', (...args: unknown[]) => {
  // Rate limit, parse and authenticate, in the order `ServiceEndpoint` uses. Raw `onNet`
  // handlers got none of the three until this; see `lib/netGuard.ts`.
  if (!guardNetEvent('phone', 'answer', noInput, args)) return;

  const src = source;
  const call = activeCalls[playerCalls[src]];
  if (!call) return;
  // A call needs a phone at both ends (MICA-339), and not a confiscated one (MICA-474). Ignored,
  // like any answer that is not theirs to give: the call rings on until the caller or the
  // timeout ends it.
  if (!phoneUsable(src)) return;

  if (isRinging(call)) {
    if (!call.group.ringing.has(src)) return;
    takeGroupCall(call, src);
  } else if (call.target !== src) {
    return;
  }

  call.answeredAt = Date.now();

  // `speaker` is whether the phone shows the control at all (MICA-246): hidden, not dead,
  // on a server whose voice setup cannot carry one. `call.id`, not the id looked up above:
  // a group call has just been re-keyed by `takeGroupCall`.
  const speaker = speakerOffered(call);
  const { id: callId } = call;
  // Both parties into the channel by the server, before either phone is told (MICA-341). The
  // client used to join on `accepted` through pma-voice's unchecked net event.
  joinVoice(call.caller, callId);
  joinVoice(src, callId);
  notifyParty('mica:client:phone:accepted', call.caller, { callId, speaker });
  // `src` is the target on both paths above: a player's own call, or the group call they won.
  notifyParty('mica:client:phone:accepted', src, { callId, speaker });
});

/**
 * The first candidate to answer a group call takes it (MICA-307).
 *
 * Synchronous from the `answer` handler's own lookup to here, so two answers cannot both win:
 * the second finds `target` set and `isRinging` false, and is not the target. Everyone else is
 * told `ended` and let go, with no call-log row — it was never their call. Not audit-logged:
 * the moderation ledger is no place for routine line traffic, and the winner's row says who.
 */
function takeGroupCall(call: ActiveCall & { group: RingGroup }, winner: number): void {
  const { ringing } = call.group;
  const oldId = call.id;
  call.target = winner;
  call.group.answererPhone = ringing.get(winner);
  const losers = [...ringing.keys()].filter((candidate) => candidate !== winner);
  ringing.clear();
  for (const loser of losers) {
    releaseCandidateKey(loser, oldId);
    endFor(loser);
  }

  // Re-keyed, because the id is the voice channel and every loser was sent the old id in
  // `incoming`. Answered under a fresh id, the losers hold one that names nothing.
  const newId = freshCallId();
  delete activeCalls[oldId];
  call.id = newId;
  activeCalls[newId] = call;
  playerCalls[call.caller] = newId;
  playerCalls[winner] = newId;
}

onNet('mica:server:phone:end', (...args: unknown[]) => {
  if (!guardNetEvent('phone', 'end', noInput, args)) return;

  releaseCallFor(source);
});

// Clean up on drop
on('playerDropped', () => {
  const src = source;
  releaseCallFor(src, src);
  keyCharacter.delete(src);
  speakerDropped(src);
  refusalLoggedAt.delete(src);
});

/**
 * And end it when a character loads on a source that is still on one (MICA-336).
 *
 * A multichar switch keeps the source and fires no `playerDropped`, so the call the previous
 * character was on stayed live: the next character sat in its pma-voice channel hearing the
 * other party, and `playerCalls` answered "Busy" to their first dial. Ended as a hang-up is,
 * with the connection still here — told `ended` and taken out of the channel — and this side's
 * row filed under the character who was on the call, not the one now on the source
 * (`logCallEnd`). The speaker goes the same way, and a bystander hearing somebody else's
 * speaker is taken out.
 *
 * Only on a real switch: `lib/shell.ts` runs this when the character changes, never on the
 * second announcement of the same load, which on qbx arrives after a spawn screen the player
 * can take a call on.
 *
 * Only a call the previous character took (MICA-383): on qbx the next character can be rung, or
 * dial, between being seated and being announced (`keyCharacter`), and that call is theirs. A
 * key with no character recorded is ended, as every key was before. One taken after a logout was
 * announced, while the framework still names the character leaving, is theirs and ended here.
 *
 * `refusalLoggedAt` is not cleared: it limits console lines per connection, not per character.
 */
forgetOnPlayerLoaded('phone-call', (src, previousCitizenid) => {
  const holder = playerCalls[src] ? keyCharacter.get(src) : undefined;
  if (holder === undefined || holder === previousCitizenid) {
    releaseCallFor(src, undefined, { src, citizenid: previousCitizenid });
  }
  speakerCharacterChanged(src);
});

/**
 * Whether `src`'s phone has been taken from them, as far as the server can see (MICA-477):
 * confiscated by `SetPhoneEnabled`, or — where this server gates on an item — no longer in their
 * inventory.
 *
 * Unlike `phoneUsable`, this **fails open**: it ends a call that is already going, so only a
 * definite answer may end one. A source the framework cannot name right now (a load in
 * progress) and a count that threw are "not taken"; an inventory that cannot count is already
 * "held" in `requireDeviceInHand`, for the reason `lib/deviceItem.ts` gives.
 */
const phoneTaken = (src: number): boolean => {
  if (isDeviceConfiscated(src, 'phone')) return true;
  const player = FrameworkBridge.getPlayer(src);
  if (!player) return false;
  try {
    requireDeviceInHand(player, 'phone');
    return false;
  } catch (error) {
    if (error instanceof PlayerFacingError) return true;
    console.error(
      `[mica] could not check whether source ${src} still holds the phone their call is on; ` +
        'the call is left up.',
      traceOf(error)
    );
    return false;
  }
};

/**
 * End the call of a player whose phone was taken (MICA-477), through the hang-up's own teardown
 * (`releaseCallFor`, which `phone:end` runs): every party told `ended` and taken out of the
 * channel, the speaker off, and a row for each side — outgoing and incoming once answered,
 * outgoing and missed while it rang. A ringing group candidate leaves only themselves, as one
 * declining does.
 *
 * Before MICA-477 a ring was refused to a confiscated phone (MICA-474) but a call already going
 * was left alone, so the player kept talking on a phone they no longer held. A dial still waiting
 * on a line's handler holds only a key; it is released, which stands that path down, and the
 * phone is sent `failed` so its dialler is not left waiting.
 */
function endCallOfTakenPhone(src: number): void {
  const callId = playerCalls[src];
  if (!callId) return;
  const reservation = !activeCalls[callId];
  // A key taken by a character no longer on the source (a switch whose own teardown has not run
  // yet) files this side's row under them, as that teardown would (MICA-336, `keyCharacter`).
  const holder = keyCharacter.get(src);
  const switched =
    holder !== undefined && holder !== FrameworkBridge.getCitizenId(src)
      ? { src, citizenid: holder }
      : undefined;
  releaseCallFor(src, undefined, switched);
  // `releaseCallFor` already sends `failed` for a released reservation when `switched` is set.
  if (reservation && !switched) emitNet('mica:client:phone:failed', src);
}

/** Confiscated by the `SetPhoneEnabled` export: ended at once. The tablet takes no calls. */
onDeviceConfiscated('phone-call', (src, device) => {
  if (device === 'phone') endCallOfTakenPhone(src);
});

/**
 * Told the phone item may have left their inventory (MICA-477): the client's inventory relay,
 * the item's use and a load all land here, and only a phone the server now sees gone ends a call.
 * A switch's own teardown is `forgetOnPlayerLoaded`'s, above.
 */
onPhoneStateChanged('phone-call', (src) => {
  if (playerCalls[src] && phoneTaken(src)) endCallOfTakenPhone(src);
});

/**
 * `micacall` — ring yourself, in game, with one player (MICA-55).
 *
 * `Phone.ts`'s own state machine requires a second connected player: `start` refuses a
 * self-call as "Busy", and `getPlayerByPhone` only ever finds someone online. This is
 * the lever around both — `injectIncomingCall` fakes the peer and nothing else, so the
 * rest of the path (NUI focus, the `callStatus` messages, the pma-voice join on answer)
 * is exactly what a real call drives.
 *
 * `micacall [number]`     — ring yourself from an arbitrary number
 * `micacall <firstname>`  — ring yourself as a seeded character (`micaseed`),
 *                             mirroring `micaseed text <firstname>`
 * `micacall end`          — force-end your own active call
 */

const respondCall = (source: number, message: string, type: 'success' | 'error' = 'success') => {
  if (source === 0) {
    console.log(`[micacall] ${message}`);
    return;
  }
  notifyPlayer(source, { type, title: 'micacall', message });
};

const DEFAULT_TEST_NUMBER = '5550100';

RegisterCommand(
  'micacall',
  (source: number, args: string[]) => {
    if (!isAdmin(source)) {
      respondCall(source, 'You do not have permission to use that.', 'error');
      return;
    }
    if (source === 0) {
      respondCall(source, 'Run this in game as the player you want to ring.', 'error');
      return;
    }

    const arg = (args?.[0] ?? '').trim();

    if (arg.toLowerCase() === 'end') {
      const ended = endActiveCallFor(source);
      respondCall(
        source,
        ended ? 'Call ended.' : "You aren't on a call.",
        ended ? 'success' : 'error'
      );
      return;
    }

    const seeded = SEED_CHARACTERS.find((c) => c.firstname.toLowerCase() === arg.toLowerCase());
    const callerPhone = seeded
      ? seeded.phone
      : (phoneNumberFrom(arg || DEFAULT_TEST_NUMBER) ?? DEFAULT_TEST_NUMBER);

    const callId = injectIncomingCall(source, callerPhone);
    if (callId === 'busy') {
      respondCall(source, "You're already on a call.", 'error');
      return;
    }
    if (callId === 'unreachable') {
      // The admin is the target, so naming the reason tells nobody anything (MICA-64).
      respondCall(source, 'Your phone cannot ring: none in hand, or it is confiscated.', 'error');
      return;
    }
    // log-identity-ok: a dev command's seeded test number, echoed to its admin
    respondCall(source, `Ringing from ${seeded ? seeded.firstname : callerPhone}.`);
  },
  false
);

/**
 * The NUI-reachable twin of `micacall [number]`, for Settings > Developer Tools'
 * "Simulate Incoming Call" — see `DeveloperTools.svelte`'s `triggerCall`. In a browser
 * that button fakes the toast locally, since there is no server to ask; in game it has
 * to go through here, the same as `applyBatteryLevel` ten lines above it in that file
 * routes through `setBatteryLevel` instead of setting client-only state. Admin-gated
 * independently of whatever the UI shows — a NUI request is not proof of intent (§2.9).
 */
/**
 * An optional caller number. Blank or absent falls back to `DEFAULT_TEST_NUMBER`, the
 * same way `micacall` with no argument does; anything that is not phone-number-shaped is
 * refused rather than defaulted, since the button only ever sends a string or nothing.
 */
const SIMULATE_INCOMING_INPUT = s.tuple([s.string({ trim: true, max: 32 }).optional()]);

onNet('mica:server:phone:simulateIncoming', (...args: unknown[]) => {
  const guarded = guardNetEvent('phone', 'simulateIncoming', SIMULATE_INCOMING_INPUT, args);
  if (!guarded) return;
  const [number] = guarded.input;

  const src = source;
  if (!isAdmin(src)) return;

  injectIncomingCall(src, number || DEFAULT_TEST_NUMBER);
});
