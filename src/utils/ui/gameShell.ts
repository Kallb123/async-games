// What every game's board hands `GameShell` beside the board itself: the line
// under the title and the rows of the ⋮ menu. Each board page built both by
// hand, the same way, so they live here.

import type { ReactNode } from "react";
import type { GameOption } from "@/components/ui/GameOptionsMenu";
import { finishedGameCopy, type FinishedGameOutcome } from "@/utils/ui/players";

/**
 * The line under a board's title: "Loading…" before its state arrives, how an
 * abandoned game ended, `finished` once the game has been played out (false,
 * null or undefined while it hasn't — so `complete && …` reads right), and
 * otherwise what `playing` says of the turn in hand.
 */
export function boardSubtitle<S>(
    gs: S | null | undefined,
    abandoned: { subtitle: string } | null,
    finished: ReactNode,
    playing: (gs: S) => ReactNode,
): ReactNode {
    if (!gs) return "Loading…";
    if (abandoned) return abandoned.subtitle;
    if (finished != null && finished !== false) return finished;
    return playing(gs);
}

/** Who won, for a game with one winner: `youWon` when it's the viewer. */
export function winnerLine(won: boolean, winnerName: string, youWon = "🏆 You won!"): string {
    return won ? youWon : `${winnerName} won`;
}

/** The finish banner's line for a game with one winner: `youWon` when it's the viewer. */
export function winnerBanner(won: boolean, winnerName: string, youWon = "You won! 🎉"): string {
    return won ? youWon : `${winnerName} won! Better luck next time.`;
}

/** Under a co-op board's title once the game is played out: `winLine`, or the team lost. */
export function coopEndLine(won: boolean, winLine: string): string {
    return won ? winLine : "💀 The team lost";
}

/**
 * What a co-op game's finish banner says once the game is played out:
 * `winMessage`, or how the team lost in the words the game logged it in (see
 * `finishedGameCopy`) — `lossFallback` only for a game that ended before a
 * reason was recorded.
 */
export function coopFinishMessage(won: boolean, game: FinishedGameOutcome | null | undefined, winMessage: string, lossFallback: string): string {
    if (won) return winMessage;
    return game?.endDetail ? `${finishedGameCopy(game)}.` : lossFallback;
}

/**
 * The ⋮ menu rows every board has: the last recap again, while there is one
 * (a game with no recap passes none), and ending the game, while it's going.
 */
export function boardMenuOptions(complete: boolean, endGame: () => void, recap?: { hasRecap: boolean; reshow: () => void }): GameOption[] {
    return [
        ...(recap?.hasRecap ? [{ key: "recap", label: "Show last recap", icon: "🔁", onClick: recap.reshow }] : []),
        ...(!complete ? [{ key: "end", label: "End game", icon: "🏳️", danger: true, onClick: endGame }] : []),
    ];
}
