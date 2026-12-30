// What every game's recap builds its rows from (`IRecapAdapter.toEvents`):
// the fields a row takes from the command that made it, and one replayed
// command bundled for the per-command functions a game splits its
// `toEvents` into. Kept apart from recap.ts, which imports every game's
// recap, so a game's recap can import this without a cycle.

import type { IGameCommand, ICommandOutcome } from "@/utils/apiModels/GameLogic";
import type { IGameEvent } from "./recap";
import type { ITurnSnapshot } from "./replay";

/** The fields a recap row takes from the command that made it. */
export type RecapEventBase = Pick<IGameEvent, "id" | "commandId" | "timestamp" | "actorId" | "actorUsername">;

/** A row's id, time and actor, from the command that made it: spread first, then the row's own fields. */
export function eventBase(command: IGameCommand): RecapEventBase {
    return {
        id: command.id,
        commandId: command.id,
        timestamp: command.timestamp,
        actorId: command.senderId,
        actorUsername: command.senderUsername,
    };
}

/** One replayed command as a game's recap reads it, with the game's own state on either side of it. */
export interface RecapStep<S> {
    /** The snapshots either side of it, for what a game reads off them besides its own state: whether the game is over, its history. */
    prev: ITurnSnapshot;
    next: ITurnSnapshot;
    prevState: S;
    nextState: S;
    command: IGameCommand;
    outcome: ICommandOutcome;
    /** Who sent it, as its rows name them. */
    name: string;
    /** What each of its rows starts from (`eventBase`). */
    base: RecapEventBase;
}

/** `toEvents`'s arguments as a `RecapStep`, each snapshot's state read as the game's own. */
export function recapStep<S>(prev: ITurnSnapshot, next: ITurnSnapshot, command: IGameCommand, outcome: ICommandOutcome): RecapStep<S> {
    return {
        prev,
        next,
        prevState: prev.specificGameState as S,
        nextState: next.specificGameState as S,
        command,
        outcome,
        name: command.senderUsername,
        base: eventBase(command),
    };
}

/** The rows of a step from the function its command's class has in `byCommand`: none for a class with no entry. */
export function eventsByCommand<T extends RecapStep<unknown>>(step: T, byCommand: Readonly<Record<string, (step: T) => IGameEvent[]>>): IGameEvent[] {
    return Object.hasOwn(byCommand, step.command.className) ? byCommand[step.command.className](step) : [];
}
