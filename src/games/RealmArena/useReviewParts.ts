import { useEffect, useMemo } from "react";
import { useResettingState } from "@/utils/hooks/useResettingState";
import type { useTurnNavigation } from "@/utils/hooks/useTurnNavigation";
import type { IRealmArenaSpecificGameStateResponse, IRealmArenaStepOutcome } from "./apiModels";
import { reviewParts, STEP_BEAT_MS, STEP_MIN_MS } from "./ui";

type Nav = ReturnType<typeof useTurnNavigation<IRealmArenaSpecificGameStateResponse, IRealmArenaStepOutcome>>;

/**
 * The parts of the review step on screen, and which of them is showing (§26.2).
 *
 * A step with parts (a co-op End turn holding the enemy's turn) is shown one
 * part at a time, whenever it is shown: each part's cues play over the board
 * as it left the part before, and the board is drawn as that part left it.
 * Any other step is the one part. Live shows none.
 *
 * A part moves on once it has played: the board says so (`setPlayedKey`, with
 * the part's `partKey`) and the part rests a beat. A part with nothing to play
 * rests a moment instead, and so does the opening step, which has no parts at
 * all. Played by hand a step's parts follow one another just the same; only
 * its last part going by ends a step, and only auto-play moves on from that.
 */
export function useReviewParts(nav: Pick<Nav, "isLive" | "previousSnapshot" | "displayedOutcome" | "displayedState" | "mode" | "viewIndex" | "playing" | "stepEnded">, still: boolean) {
    const { isLive, previousSnapshot: previous, displayedOutcome: stepOutcome, playing, stepEnded, viewIndex } = nav;
    const stepFighters = nav.displayedState?.fighters;
    const stepMap = nav.displayedState?.map ?? "";
    const parts = useMemo(
        () => !isLive && previous ? reviewParts(stepMap, stepOutcome, previous.specificGameState, stepFighters, { still, rulesVersion: previous.specificGameState.rulesVersion }) : [],
        [isLive, previous, stepMap, stepOutcome, stepFighters, still],
    );
    const stepNow = `${nav.mode}:${viewIndex}`;
    const [reached, setReached] = useResettingState(0, stepNow);
    // The playback the board has told us has played, for the step on screen
    // only: a key left over from another step can't move this one on.
    const [playedKey, setPlayedKey] = useResettingState<string | null>(null, stepNow);
    const partIndex = Math.min(reached, Math.max(0, parts.length - 1));
    const part = parts[partIndex];
    const partKey = `step:${viewIndex}:${partIndex}`;
    const partPlays = !isLive && !!part && part.cues.length > 0;
    const lastPart = partIndex >= parts.length - 1;
    useEffect(() => {
        if (isLive || (partPlays && playedKey !== partKey)) return;
        const rested = setTimeout(() => {
            if (!lastPart) setReached(partIndex + 1);
            else if (playing) stepEnded(viewIndex);
        }, partPlays ? STEP_BEAT_MS : STEP_MIN_MS);
        return () => clearTimeout(rested);
    }, [isLive, partPlays, playedKey, partKey, lastPart, partIndex, playing, stepEnded, viewIndex, setReached]);
    return { previous, parts, part, partIndex, partKey, partPlays, playedKey, setPlayedKey };
}
