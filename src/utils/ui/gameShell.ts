// What every game's board hands `GameShell` beside the board itself: the line
// under the title and the rows of the ⋮ menu. Each board page built both by
// hand, the same way, so they live here.

import type { ReactNode } from "react";
import type { GameOption } from "@/components/ui/GameOptionsMenu";

/**
 * The line under a board's title: "Loading…" before its state arrives, how an
 * abandoned game ended, `finished` once the game has been played out (false
 * while it hasn't), and otherwise what `playing` says of the turn in hand.
 */
export function boardSubtitle<S>(
    gs: S | null | undefined,
    abandoned: { subtitle: string } | null,
    finished: ReactNode | false,
    playing: (gs: S) => ReactNode,
): ReactNode {
    if (!gs) return "Loading…";
    if (abandoned) return abandoned.subtitle;
    if (finished !== false) return finished;
    return playing(gs);
}

/** Who won, for a game with one winner: `youWon` when it's the viewer. */
export function winnerLine(won: boolean, winnerName: string, youWon = "🏆 You won!"): string {
    return won ? youWon : `${winnerName} won`;
}

/**
 * What a co-op game's finish banner says once the game is played out:
 * `winMessage`, or how the team lost in the words the game logged it in
 * (`teamEnding`, from `finishedGameCopy`) — `lossFallback` only for a game that
 * ended before a reason was recorded.
 */
export function coopFinishMessage(won: boolean, endDetail: string | undefined, teamEnding: string | null, winMessage: string, lossFallback: string): string {
    if (won) return winMessage;
    return endDetail ? `${teamEnding}.` : lossFallback;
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
