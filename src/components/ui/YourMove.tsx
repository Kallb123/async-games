import type { ReactNode } from "react";

/**
 * The line under a board's title on the viewer's own turn: "Your move", then
 * what the turn asks of them — "roll the die", "3 actions left".
 */
export function YourMove({ children }: { children: ReactNode }) {
    return <><span className="ag-hi">Your move</span> · {children}</>;
}

/**
 * That line for a co-op game played in actions (Outbreak, Banned Islet): whose
 * move it is, what the turn's phase asks first (a discard, a forecast) when it
 * asks anything, and otherwise the actions left.
 */
export function ActionsTurnLine({ isMyTurn, mover, ask, actionsLeft }: { isMyTurn: boolean; mover: string; ask: ReactNode; actionsLeft: number }) {
    if (!isMyTurn) return <>{mover}&apos;s move</>;
    if (ask) return <span className="ag-hi">{ask}</span>;
    return <YourMove>{actionsLeft} actions left</YourMove>;
}
