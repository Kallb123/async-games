import { useEffect, useState } from "react";
import type { NavMode } from "@/utils/hooks/useTurnNavigation";
import type { RealmArenaPartState } from "./apiModels";
import type { AimFollow, Playback } from "./components/RealmArenaBoard";
import { endOf, STEP_BEAT_MS, type ActionFollow } from "./ui";

/** The viewer's own action or End turn played over the board as it comes back: one playback, or a co-op End turn's parts one after another (`index`), resting a beat between (`rested`). */
interface OwnPlayback {
    playbacks: { playback: Playback; follow: AimFollow | ActionFollow | null; state?: RealmArenaPartState }[];
    index: number;
    rested: boolean;
}

/** The viewer's own playback once the board has played the one with `key`: the last let go of, an earlier part resting its beat before the next. */
function ownPlayed(current: OwnPlayback | null, key: string): OwnPlayback | null {
    if (current?.playbacks[current.index]?.playback.key !== key) return current;
    return current.index >= current.playbacks.length - 1 ? null : { ...current, rested: true };
}

/** How long past its end a part of the viewer's own playback waits to be told it has played, before it is let go of anyway: room for the glide to it, however slow. */
const OWN_STUCK_MS = 4000;

/**
 * What the viewer's own last action or End turn did, played over the board as
 * it comes back (§26.1). An ordinary action is one playback. A co-op End turn
 * comes back with the warband's whole turn, and plays one part per warband
 * action, the same as the review does: each its own playback, its own view and
 * the board as that part left it (`state`, absent on the last, whose board is
 * the live one), one after another, resting a beat between once the board has
 * said the one on screen has played (`played`).
 *
 * Gone once the board says the last has played — and gone on leaving live for
 * a review (`mode`), whether or not the board had played it, so coming back
 * doesn't play it again. Nor does it outlast the board: the recap screen takes
 * the board's place (`recapShowing`), and coming back from it shouldn't play
 * the turn the recap has just told. A part the board never says has played — a
 * view that never lands, say — is let go of anyway, a while after it should
 * have ended, so the turn's controls, hidden while a part of the viewer's own
 * End turn plays, can't stay hidden.
 */
export function useOwnPlayback(mode: NavMode, recapShowing: boolean) {
    const [own, setOwn] = useState<OwnPlayback | null>(null);
    // Reset during render by hand rather than by `useResettingState`: `own` is
    // moved on with an updater (`setOwn(current => …)`), which its setter
    // doesn't take.
    const [ownMode, setOwnMode] = useState(mode);
    if (ownMode !== mode) {
        setOwnMode(mode);
        setOwn(null);
    }
    if (recapShowing && own) setOwn(null);
    const ownNow = own?.playbacks[own.index] ?? null;
    const ownRested = !!own?.rested;
    const ownIndex = own?.index ?? 0;
    useEffect(() => {
        if (!ownRested) return;
        const rested = setTimeout(() => {
            setOwn(current => current && current.index === ownIndex ? { ...current, index: ownIndex + 1, rested: false } : current);
        }, STEP_BEAT_MS);
        return () => clearTimeout(rested);
    }, [ownRested, ownIndex]);
    const ownKey = ownNow?.playback.key;
    const ownEnd = ownNow ? endOf(ownNow.playback.cues) : 0;
    useEffect(() => {
        if (!ownKey) return;
        const stuck = setTimeout(() => setOwn(current => ownPlayed(current, ownKey)), ownEnd + OWN_STUCK_MS);
        return () => clearTimeout(stuck);
    }, [ownKey, ownEnd]);
    /** The board has played the playback with this key through to its end: the last is let go of, an earlier part rests its beat. */
    const played = (key: string) => setOwn(current => ownPlayed(current, key));
    /** Plays `playbacks` one after another from the first: none at all lets go of whatever was playing. */
    const start = (playbacks: OwnPlayback["playbacks"]) => setOwn(playbacks.length > 0 ? { playbacks, index: 0, rested: false } : null);
    /** Lets go of whatever was playing: an undo, or an action with nothing to play. */
    const clear = () => setOwn(null);
    return { ownNow, start, clear, played };
}
