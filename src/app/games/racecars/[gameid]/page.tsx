'use client'
import { use } from "react";
import { usePathname } from "next/navigation";
import { FcmTokenComp } from "@/components/FirebaseForeground";
import { uuidString } from "@/utils/apiModels/GameDataApi";
import { RaceCarsMove, RaceCarsSlipstream } from "@/utils/apiModels/GameLogic";
import type { IRaceCarsGameDataResponse, IRaceCarsSpecificGameStateResponse } from "@/games/RaceCars/apiModels";
import RaceCarsBoard from "@/games/RaceCars/components/RaceCarsBoard";
import RaceCarsActions from "@/games/RaceCars/components/RaceCarsActions";
import RaceCarsEndMoveScreen from "@/games/RaceCars/components/RaceCarsEndMoveScreen";
import RaceCarsStartScreen from "@/games/RaceCars/components/RaceCarsStartScreen";
import { MIN_MOVE_STEPS, SLIPSTREAM_STEPS, spaceKey } from "@/games/RaceCars/board";
import { moveOptions, slipstreamMoveOptions, unavoidableOilDestinations } from "@/games/RaceCars/rules";
import type { IRaceCarsArrivalOutcome, IRaceCarsStartOutcome } from "@/games/RaceCars/RaceCarsLogic";
import { cornerStat, positionOf, rowsBehindLeader, rulesState, standings, wearSummary } from "@/games/RaceCars/ui";
import { guide as raceCarsGuide } from "@/games/RaceCars/guide";
import { tutorial as raceCarsTutorial } from "@/games/RaceCars/tutorial";
import GameShell from "@/components/ui/GameShell";
import { boardMenuOptions, boardSubtitle } from "@/utils/ui/gameShell";
import { YourMove } from "@/components/ui/YourMove";
import GameScoreboard, { ScoreEntry } from "@/components/ui/GameScoreboard";
import GameFinishBanner from "@/components/ui/GameFinishBanner";
import Stat from "@/components/ui/Stat";
import TurnNavControls from "@/components/games/TurnNavControls";
import TurnRecapScreen from "@/components/games/TurnRecapScreen";
import { useAuthGuard } from "@/utils/hooks/useAuthGuard";
import { useEndGame } from "@/utils/hooks/useEndGame";
import { useGameData } from "@/utils/hooks/useGameData";
import { useGameIntro } from "@/utils/hooks/useGameIntro";
import { useHeightVar } from "@/utils/hooks/useHeightVar";
import { useHistoryReactions } from "@/utils/hooks/useHistoryReactions";
import { useResettingState } from "@/utils/hooks/useResettingState";
import { useOutcomeReveal } from "@/utils/hooks/useOutcomeReveal";
import { useSubmitCommand } from "@/utils/hooks/useSubmitCommand";
import { liveGameView, useTurnNavigation } from "@/utils/hooks/useTurnNavigation";
import { useTurnRecap } from "@/utils/hooks/useTurnRecap";
import { playerColourForId } from "@/utils/ui/playerColours";
import { abandonedGameStatus, isPlayersTurn, nameForUserId, scoreboardSeatOrder } from "@/utils/ui/players";
import { tourOnScreen, tutorialRun } from "@/utils/ui/gameTutorials";
import { pluralize } from "@/utils/ui/text";

/**
 * The two things a Race Cars command can hand back worth a screen: §6a's
 * getaway and §23.7 PR 5's arrival. One `useOutcomeReveal` over both rather than
 * a second copy of the hook — only one of them can ever be in flight, because
 * they are two different phases of one turn, and the outcome already says which
 * by carrying one field or the other.
 */
type RaceCarsReveal = Partial<IRaceCarsArrivalOutcome & IRaceCarsStartOutcome>;

/** What the top bar says the driver on turn is being asked for. */
function turnPrompt(phase: IRaceCarsSpecificGameStateResponse['playerStates'][string]['phase'] | undefined, roll: number | null, towing: boolean): string {
    if (towing) return 'slipstream — take the tow or wave it away';
    if (phase === 'start') return 'lights out — roll for the start';
    if (phase === 'move' && roll !== null) return `rolled ${roll} — pick a space`;
    return 'pick a gear';
}

type RCState = IRaceCarsSpecificGameStateResponse;
type RCDriver = RCState['playerStates'][string];

/**
 * §11 bounds the brake spend at what is in the pool and at leaving one space
 * to drive; `RaceCarsMove` refuses anything outside that, so the screen is
 * clamped to the same window rather than allowed to build a command the
 * server will only throw away. None before the roll.
 */
function appliedBrakeOf(me: RCDriver | undefined, brake: number): number {
    if (me?.roll == null) return 0;
    return Math.min(brake, Math.max(0, Math.min(me.brakes, me.roll - MIN_MOVE_STEPS)));
}

/**
 * How far the car is being asked to travel: §7 step 2's rolled move less the
 * brakes dialled in, or §12's fixed three-space tow. Null whenever the driver
 * isn't choosing a destination at all — not their turn, or a held turn
 * (docs/undo.md §5), which has nothing left to decide until the hold closes.
 */
function legDistance(me: RCDriver, towing: boolean, appliedBrake: number): number | null {
    if (towing) return SLIPSTREAM_STEPS;
    return me.phase === 'move' && me.roll !== null ? me.roll - appliedBrake : null;
}

/** Where a leg of `distance` may finish — a tow's reach being `slipstreamMoveOptions` rather than the raw walk. */
function legOptions(gs: RCState, myUserId: string, distance: number, towing: boolean) {
    return towing ? slipstreamMoveOptions(rulesState(gs), myUserId) : moveOptions(rulesState(gs), myUserId, distance);
}

/**
 * The tour's signals (src/games/RaceCars/tutorial.ts says what each one
 * means). `livePhase` is the phase this driver can act in right now, if any.
 */
function tourFlags(me: RCDriver | undefined, livePhase: RCDriver['phase'] | undefined, isMyTurn: boolean) {
    return {
        canLaunch: livePhase === 'start',
        hasLaunched: me?.startRoll != null,
        canShift: livePhase === 'shift',
        hasShifted: !!me && me.phase !== 'shift',
        hasMoved: livePhase !== 'start' && livePhase !== 'shift' && livePhase !== 'move',
        waiting: !isMyTurn,
    };
}

export default function GameRaceCars({ params }: { params: Promise<{ gameid: uuidString }> }) {
    const pathName = usePathname();
    console.log(`GET ${pathName}`);
    const { user } = useAuthGuard();

    const { gameid } = use(params);
    const gameId = gameid;

    const { gameData, setGameData, getGameData, loading: loadingGame } = useGameData<IRaceCarsGameDataResponse>(gameId);
    const historyReact = useHistoryReactions(gameId, user?.id, setGameData, getGameData);
    const { submitCommand: rawSubmitCommand, submitting, pendingTarget } = useSubmitCommand<IRaceCarsGameDataResponse>(gameId, user, setGameData, getGameData, gameData);
    const { endGame } = useEndGame(gameId);

    // The reveals this game shows over the board, caught by one hook rather than
    // two: §23.7 PR 5's end-of-move (whichever of the two moving commands just
    // resolved hands back what the corner made of the roll, and whether a tow is
    // on offer) and §6a's getaway (the startup round's d20). The hook wraps
    // every submit, so either is caught whether the tap came from the circuit or
    // from the turn sheet; a shift carries neither and falls straight through.
    const { submitCommand, reveal, dismiss: dismissReveal } =
        useOutcomeReveal<RaceCarsReveal>(rawSubmitCommand, (outcome) => {
            const resolved = outcome as RaceCarsReveal;
            return resolved.start || resolved.arrival ? resolved : null;
        });

    // Turn review steps back through the match's recorded commands. `canPlan`
    // is false permanently and by design (§23.5): a planner would resolve one
    // hypothetical roll and show a driver a concrete board they will not get,
    // when the decision this game asks for is which *band* to bet on. The reach
    // band in the turn sheet is what ships instead. `plannableCommands` stays
    // empty on the replay adapter for the second, harder reason — the timeline
    // route deliberately does not strip recorded randomness, so an entry there
    // would accept a driver's own chosen die.
    const nav = useTurnNavigation<IRaceCarsSpecificGameStateResponse>(gameId, liveGameView(gameData));
    const recapAvailable = gameData?.recapAvailable ?? false;

    // "Since you were last here": the away-time narrative is the order
    // changing (§23.5) — shown before the board on open when moves happened
    // while this driver was away, exactly as every other recap-carrying game
    // wires it (see useTurnRecap).
    const recap = useTurnRecap(gameId, { viewerId: user?.id, setGameData, getGameData });

    // The first-race welcome — the guided tour, with the how-to-play popup
    // behind it in the ⋮ menu (see GameShell's `guide`/`tutorial`/`intro`
    // props).
    const gameIntro = useGameIntro('racecars');

    // The turn sheet is pinned to the bottom of the screen (§19.2's board is a
    // 214-space circuit — zoomed in, it's easily taller than the viewport, and
    // a roll left in the ordinary flow below it would be scrolled out of sight
    // exactly when a driver needs to read it). `--ag-actions-dock-height` is
    // what holds the board clear of the pinned sheet's own measured height.
    const measureActionsDock = useHeightVar("--ag-actions-dock-height");

    const gs = nav.displayedState;
    const complete = nav.displayedComplete;
    const displayedCurrentTurn = nav.displayedCurrentTurn;
    const isMyTurn = isPlayersTurn(nav.isLive, user, displayedCurrentTurn) && !complete;
    // docs/undo.md §5: once a leg that ended the turn is held open for its own
    // undo window, nothing is left to decide until the hold closes — the board
    // offers no destination (RaceCarsActions replaces the whole turn sheet
    // with Pass now / Undo, below) rather than a reachable-space set the
    // server would refuse anyway. `autoEndTurnAt` is only ever sent to the
    // driver it is held for, so this is never true off-turn.
    const holdOpen = !!gs?.autoEndTurnAt;
    const myUserId = user?.id ?? '';
    const usernameList = gameData?.usernameList ?? [];
    const userIdList = gameData?.userIdList ?? [];
    const scoreboardOrder = scoreboardSeatOrder(gameData, myUserId);
    const me = gs?.playerStates[myUserId];

    // §11's brake spend, dialled in before the destination is tapped and sent
    // with it on one `RaceCarsMove`. It lives up here rather than in the turn
    // sheet because the spaces the board makes tappable are the roll *minus*
    // it, and it resets whenever the turn moves on so a dialled-in spend can
    // never carry into the next roll.
    const [brake, setBrake] = useResettingState(0, `${displayedCurrentTurn}:${me?.roll ?? ''}`);

    const appliedBrake = appliedBrakeOf(me, brake);
    const towing = !!me && isMyTurn && me.phase === 'slipstream';
    const distance = gs && me && isMyTurn && !holdOpen ? legDistance(me, towing, appliedBrake) : null;

    // Where this leg may finish, straight off the same pure rules the commands
    // validate against (§23.4) — so a space the board offers is a space the
    // server accepts, and the two can never drift. Worked out once and handed
    // to the turn sheet as well: the board's tappable set and the sheet's "tap
    // one of N" are two readings of this one answer, and computing it twice is
    // how they come to disagree about a road that traffic has closed. A tow's
    // reach is `slipstreamMoveOptions` rather than the raw walk: a destination
    // that carries the car into a corner it is not already in with no brake
    // left to pay for it is not a space this driver may legally tap (§12).
    const options = gs && distance !== null ? legOptions(gs, myUserId, distance, towing) : null;
    const validSpaces = new Set((options?.spaces ?? []).map(space => spaceKey(space.row, space.lane)));
    const unavoidableOilSpaces = gs && distance !== null ? unavoidableOilDestinations(rulesState(gs), myUserId, distance) : new Set<string>();

    // One tap on the circuit, whichever leg of the turn it is: §12's tow is a
    // move and is chosen the same way, so the board learns nothing new about
    // the phase and this is the one place that branches on it.
    function chooseDestination(row: number, lane: number) {
        if (!isMyTurn || submitting || holdOpen) return;
        if (towing) {
            const tow = new RaceCarsSlipstream();
            tow.tow = { row, lane };
            submitCommand(tow, undefined, `tow:${row}:${lane}`);
            return;
        }
        const command = new RaceCarsMove();
        command.row = row;
        command.lane = lane;
        command.brake = appliedBrake;
        submitCommand(command, undefined, `move:${row}:${lane}`);
    }

    // The tour's signals (tourFlags). The step list freezes on whichever of
    // them hold when the tour opens; after that only the current step's
    // `advanceOn` is watched.
    const livePhase = isMyTurn && !holdOpen ? me?.phase : undefined;
    const tutorial = tutorialRun(raceCarsTutorial, tourFlags(me, livePhase, isMyTurn), { active: nav.isLive && !complete });
    // A getaway or a move taken during the tour would otherwise swap the whole
    // board — tour and all — for its reveal, and the tour would start over when
    // the board came back. The reveal waits instead, and shows when the tour
    // closes: the turn sheet says everything it would have in the meantime.
    const touring = tourOnScreen(tutorial, gameIntro);

    const currentTurnUsername = nameForUserId(gameData, displayedCurrentTurn);
    const abandoned = abandonedGameStatus(complete, gameData?.endReason);
    const order = gs ? standings(gs) : [];

    const subtitle = boardSubtitle(gs, abandoned, complete && `🏁 ${nameForUserId(gameData, gameData?.winner)} takes the flag`,
        gs => isMyTurn
            ? <YourMove>{turnPrompt(me?.phase, me?.roll ?? null, towing)}</YourMove>
            // `round` is 1-based from the grid (§6a's startup round is round
            // one), so it is printed as it stands: a screen that added one
            // would call the start "round 2" while the turn sheet, the log and
            // the guide all call it the first.
            : <>{currentTurnUsername}&apos;s move · round {gs.round}</>);

    const scoreEntries: ScoreEntry[] = gs
        ? scoreboardOrder.flatMap((userId): ScoreEntry[] => {
            const ps = gs.playerStates[userId];
            if (!ps) return [];
            return [{
                id: userId,
                name: userId === myUserId ? 'You' : ps.username,
                color: playerColourForId(userId, userIdList),
                sub: wearSummary(ps.gear, ps.tyres, ps.brakes, ps.gearbox),
                // §4.2's classification, which is the only score this game
                // keeps — and the race number beside it is §19's second
                // identity channel, printed on the car as well as here.
                //
                // Once the flag is out the recorded classification is the
                // answer rather than a fresh reading of the road: the winner is
                // sitting on row 2 of a lap they will never finish.
                score: <>P{ps.finishedPosition ?? positionOf(order, userId)} <span className="ag-rc-racenum">#{ps.raceNumber}</span></>,
                isMe: userId === myUserId,
                isActive: userId === displayedCurrentTurn && !complete,
                // A car that has spun is missing its next turn, which is worth
                // the ring: nothing else on this pill says so.
                warn: ps.skipNextTurn,
            }];
        })
        : [];

    const menuOptions = boardMenuOptions(complete, endGame, recap);

    const gap = gs && me ? rowsBehindLeader(gs, myUserId) : 0;
    const corner = gs && me ? cornerStat(gs, myUserId) : null;

    // Shown once, over the board, the instant a move comes back — and never
    // while stepping back through the match, where the timeline is the story.
    //
    // The tow offer is re-read off the live board rather than trusted from the
    // response that opened the screen: a turn the sweep has already moved past
    // no longer has a decision in it, and a prompt for one somebody else has
    // made is worse than no prompt. What the corner made of the roll does not
    // go stale and still reads.
    if (recap.show) {
        return (
            <TurnRecapScreen
                recap={recap.recap!}
                cta="See the grid →"
                onDismiss={recap.dismiss}
                viewerId={user?.id}
                onReact={recap.react}
            />
        );
    }

    if (reveal?.start && gs && nav.isLive && !touring) {
        return <RaceCarsStartScreen start={reveal.start} onDismiss={dismissReveal} />;
    }

    if (reveal?.arrival && gs && nav.isLive && !touring) {
        const arrival = reveal.arrival;
        return (
            <RaceCarsEndMoveScreen
                trackId={gs.trackId}
                roll={arrival.roll}
                arrival={arrival.towOffered && !towing ? { ...arrival, towOffered: false } : arrival}
                onDismiss={dismissReveal}
                holdDeadline={gs.autoEndTurnAt}
                canUndo={gs.canUndo}
                submitCommand={submitCommand}
                pendingTarget={pendingTarget}
            />
        );
    }

    return (
        <GameShell
            title="Race Cars"
            subtitle={subtitle}
            options={gs ? menuOptions : undefined}
            busy={submitting || loadingGame || nav.loading}
            log={{ entries: nav.displayedHistory, userIdList, viewerId: myUserId, onReact: nav.isLive ? historyReact : undefined }}
            chat={{ gameId, userIdList, usernameList }}
            className="ag-game--racecars"
            guide={raceCarsGuide}
            tutorial={tutorial}
            intro={gameIntro}
        >
            <FcmTokenComp />

            {scoreEntries.length > 0 && <GameScoreboard entries={scoreEntries} />}

            {gs && me && (
                <div className="ag-stat-row" data-tour="rc-stats">
                    {/* Clamped at both ends: a grid drawn behind the finish line
                        seats the field a lap short (§15, `startingLaps`), so before
                        its first crossing `lapsCompleted` is −1 and the lap a driver
                        is working on is still the first one. */}
                    <Stat value={`${Math.min(Math.max(me.lapsCompleted, 0) + 1, gs.laps)}/${gs.laps}`} label={gs.laps === 1 ? 'Lap' : 'Laps'} />
                    <Stat value={gap === 0 ? 'Leader' : `−${gap}`} label={gap === 0 ? 'Position' : 'Rows off the lead'} />
                    {corner && <Stat value={corner.value} label={corner.label} />}
                </div>
            )}

            {complete && (
                <GameFinishBanner
                    message={abandoned
                        ? abandoned.message
                        : gameData?.winner === myUserId
                            ? 'You take the chequered flag! 🏁'
                            : `${nameForUserId(gameData, gameData?.winner)} takes the chequered flag.`}
                    gameId={gameId}
                    gameUrl="racecars"
                    usernameList={usernameList}
                    userIdList={userIdList}
                    myUserId={myUserId}
                    turnTimer={gameData?.turnTimer}
                />
            )}

            {gs && (
                <>
                    <div className="ag-board-area">
                        <RaceCarsBoard
                            gs={gs}
                            userIdList={userIdList}
                            myUserId={myUserId}
                            validSpaces={validSpaces}
                            unavoidableOilSpaces={unavoidableOilSpaces}
                            onSpaceClick={isMyTurn && !submitting ? chooseDestination : undefined}
                            boardTag={options
                                ? `${towing ? 'Take the tow' : 'Choose where to stop'} · ${pluralize(options.spaces.length, 'space')}`
                                : null}
                        />
                    </div>

                    {nav.isLive && !complete && (
                        <div className="ag-dock ag-actions-dock" ref={measureActionsDock} data-tour="rc-sheet">
                            <RaceCarsActions
                                gs={gs}
                                myUserId={myUserId}
                                brake={appliedBrake}
                                setBrake={setBrake}
                                options={options}
                                submitCommand={submitCommand}
                                pendingTarget={pendingTarget}
                                readOnly={!isMyTurn}
                            />
                        </div>
                    )}

                    {recapAvailable && (
                        <TurnNavControls nav={nav as unknown as ReturnType<typeof useTurnNavigation>} canPlan={false} userIdList={userIdList} />
                    )}
                </>
            )}
        </GameShell>
    );
}
