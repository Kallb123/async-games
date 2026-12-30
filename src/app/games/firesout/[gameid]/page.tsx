'use client'
import { use, useState } from "react";
import { usePathname } from "next/navigation";
import { FcmTokenComp } from "@/components/FirebaseForeground";
import { uuidString } from "@/utils/apiModels/GameDataApi";
import { FiresOutAction, FiresOutUndo, IFiresOutEndTurnOutcome } from "@/utils/apiModels/GameLogic";
import type { IFiresOutGameDataResponse, IFiresOutSpecificGameStateResponse } from "@/games/FiresOut/apiModels";
import FiresOutBoard from "@/games/FiresOut/components/FiresOutBoard";
import FiresOutActions, { FiresOutBoardMode } from "@/games/FiresOut/components/FiresOutActions";
import FiresOutAdvanceFireResult, { AdvanceFireDisplay, buildAdvanceFireDisplay } from "@/games/FiresOut/components/FiresOutAdvanceFireResult";
import GameShell from "@/components/ui/GameShell";
import { boardMenuOptions, boardSubtitle, coopFinishMessage } from "@/utils/ui/gameShell";
import GameScoreboard, { ScoreEntry } from "@/components/ui/GameScoreboard";
import GameFinishBanner from "@/components/ui/GameFinishBanner";
import ReadOnlyPanel from "@/components/ui/ReadOnlyPanel";
import Stat from "@/components/ui/Stat";
import TurnNavControls from "@/components/games/TurnNavControls";
import TurnRecapScreen from "@/components/games/TurnRecapScreen";
import { useAuthGuard } from "@/utils/hooks/useAuthGuard";
import { useEndGame } from "@/utils/hooks/useEndGame";
import { useGameData } from "@/utils/hooks/useGameData";
import { useGameIntro } from "@/utils/hooks/useGameIntro";
import { useHistoryReactions } from "@/utils/hooks/useHistoryReactions";
import { useManualEndTurnHold } from "@/utils/hooks/useManualEndTurnHold";
import { useSubmitCommand } from "@/utils/hooks/useSubmitCommand";
import { useResettingState } from "@/utils/hooks/useResettingState";
import { liveGameView, useTurnNavigation } from "@/utils/hooks/useTurnNavigation";
import { useTurnRecap } from "@/utils/hooks/useTurnRecap";
import { guide as firesOutGuide } from "@/games/FiresOut/guide";
import { figureIdentity, isSoloCrew } from "@/games/FiresOut/figures";
import { rematchFlag } from "@/utils/ui/rematch";
import { DAMAGE_TO_COLLAPSE, FO_CREW_PARAM, FO_SOLO_PARAM, VICTIMS_LOST_TO_LOSE, VICTIMS_TO_WIN } from "@/games/FiresOut/board";
import {
    canCrewChange,
    canDisposeHazmatOnSite,
    canTreat,
    legalChopTargets,
    legalDeckGunTargets,
    legalDoorTargets,
    legalDriveTargets,
    legalExtinguishTargets,
    legalMoveTargets,
    legalRevealTargets,
    specialistDef,
    SpecialistId,
    totalDamage,
    VehicleId,
} from "@/games/FiresOut/rules";
import { abandonedGameStatus, finishedGameCopy, isPlayersTurn, nameForUserId, reorderAllByIds, scoreboardSeatOrder } from "@/utils/ui/players";

type FOState = IFiresOutSpecificGameStateResponse;
type FOFigure = FOState['firefighters'][number];

/**
 * §8, §11: what a plain (non-Paramedic) 'move' with carry:true would pick up
 * leaving `space` — a revealed victim takes priority over a hazmat sharing
 * the same space, matching applyMove's own pickup priority (FiresOutLogic.ts).
 * Null once already carrying/escorting something, or when there's nothing
 * here to pick up at all.
 */
function carryPickup(carrying: boolean, space: FOState['spaces'][number] | null): 'victim' | 'hazmat' | null {
    if (carrying) return null;
    if (space?.poi?.revealed && space.poi.victim) return 'victim';
    return space?.hazmat ? 'hazmat' : null;
}

/**
 * §12.1: which vehicle (if either) `ff` is standing at — the only thing that
 * decides what 'drive' can target and which vehicle the command names (§17.6
 * step 9).
 */
function vehicleAt(gs: FOState, ff: FOFigure): VehicleId | null {
    if (ff.space === gs.engine) return 'engine';
    return ff.space === gs.ambulance ? 'ambulance' : null;
}

/** What a mode's targets are worked out from: the active figure, the one a move moves, and whether it carries. */
interface Aim {
    gs: FOState;
    ff: FOFigure;
    mover: FOFigure;
    carry: boolean;
}

// The spaces each mode can target. Drive is from the vehicle the active
// figure stands at, and only 'move' is ever directed (§11's table: command
// AP funds moving a teammate, not driving).
const MODE_TARGETS: Record<FiresOutBoardMode, (aim: Aim) => number[]> = {
    move: ({ gs, mover, carry }) => legalMoveTargets(gs.spaces, gs.edges, mover, carry),
    door: ({ gs, ff }) => legalDoorTargets(gs.edges, ff),
    extinguish: ({ gs, ff }) => legalExtinguishTargets(gs.spaces, ff),
    chop: ({ gs, ff }) => legalChopTargets(gs.edges, ff),
    drive: ({ gs, ff }) => {
        const vehicle = vehicleAt(gs, ff);
        return vehicle ? legalDriveTargets(ff, gs, vehicle) : [];
    },
    deckGun: ({ gs, ff }) => legalDeckGunTargets(gs.firefighters, ff, gs.engine),
    reveal: ({ gs, ff }) => legalRevealTargets(gs.spaces, ff),
};
const MODES = Object.keys(MODE_TARGETS) as FiresOutBoardMode[];
/** The modes only the experienced rules have (§12). */
const EXPERIENCED_MODES: ReadonlySet<FiresOutBoardMode> = new Set(['drive', 'deckGun', 'reveal']);

/** How many targets each mode has, for its button: none for a mode the rules being played don't have. */
function targetCountsOf(aim: Aim | null, experienced: boolean): Record<FiresOutBoardMode, number> {
    return Object.fromEntries(MODES.map(mode =>
        [mode, aim && (experienced || !EXPERIENCED_MODES.has(mode)) ? MODE_TARGETS[mode](aim).length : 0])) as Record<FiresOutBoardMode, number>;
}

const CARRYING_LABEL: Record<'victim' | 'hazmat' | 'escort', string> = {
    victim: '🧍 carrying', hazmat: '☣️ carrying', escort: '🚶 escorting',
};

/** A figure's scoreboard line: its specialist under the experienced rules, its AP, and what it carries. */
const crewLine = (ff: FOFigure, experienced: boolean) => [
    experienced ? specialistDef(ff.specialist).label : null,
    `${ff.apLeft} AP${ff.bankedAp > 0 ? ` · ${ff.bankedAp} banked` : ''}`,
    ff.carrying ? CARRYING_LABEL[ff.carrying] : null,
].filter(Boolean).join(' · ');

// fires-out-gdd.md §17.6 step 5 (board), step 11 (turn recap). The crew
// planner is still a later step (13) — useTurnNavigation is wired with
// canPlan={false}, the same way Outbreak's board waits on its own step 13.
export default function GameFiresOut({ params }: { params: Promise<{ gameid: uuidString }> }) {
    const pathName = usePathname();
    console.log(`GET ${pathName}`);
    const { user } = useAuthGuard();

    const { gameid } = use(params);
    const gameId = gameid;

    const { gameData, setGameData, getGameData, loading: loadingGame } = useGameData<IFiresOutGameDataResponse>(gameId);
    const historyReact = useHistoryReactions(gameId, user?.id, setGameData, getGameData);
    const { submitCommand, submitting, pendingTarget } = useSubmitCommand<IFiresOutGameDataResponse>(gameId, user, setGameData, getGameData, gameData);
    const { endGame } = useEndGame(gameId);

    // Turn review steps back through the match's real actions (one per played
    // command, not one per figure's whole turn); the board, scoreboard and log
    // all render whichever point is being viewed. The crew planner (step 13)
    // is what turns planning on — until then FiresOutActions never appears
    // while reviewing, so canPlan stays false (isMyTurn below already gates
    // every submit handler on nav.isLive).
    const nav = useTurnNavigation<IFiresOutSpecificGameStateResponse>(gameId, liveGameView(gameData));
    const recapAvailable = gameData?.recapAvailable ?? false;

    // "Since you were last here": the fire advanced once per crewmate since
    // you last looked (§7, §17.6 step 11) — shown before the board whenever
    // it's our turn and something happened while we were away.
    const recap = useTurnRecap(gameId, { viewerId: user?.id, setGameData, getGameData });

    const gs = nav.displayedState;
    const complete = nav.displayedComplete;
    const displayedCurrentTurn = nav.displayedCurrentTurn;
    const userIdList = gameData?.userIdList ?? [];
    const usernameList = gameData?.usernameList ?? [];
    const myUserId = user?.id ?? '';
    const isMyTurn = isPlayersTurn(nav.isLive, user, displayedCurrentTurn) && !complete;
    const activeFf = gs?.firefighters[gs.activeFirefighter];
    // docs/undo.md §5: End turn runs the Advance Fire, so it can never be taken
    // back — but a move before it can, so a tap on End turn with something to
    // undo waits ten seconds (client-side, as Settlements & Cities' does)
    // before it sends. The hold lasts only while it is still the viewer's turn
    // with a move to take back.
    const endTurnHold = useManualEndTurnHold(!!gs?.canUndo, isMyTurn);
    const holdingEndTurn = endTurnHold.holdDeadline !== null;
    // §1's solitaire mode (§17.6 step 12): one player holding the whole crew.
    // Presentation only — every rule already works per figure.
    const solo = isSoloCrew(gs?.firefighters ?? []);
    // What one figure is called and coloured, wherever this screen shows one:
    // a pawn, a scoreboard pill, a knockdown line, the "directing…" label.
    const identityFor = (index: number) => figureIdentity(index, gs?.firefighters ?? [], userIdList, myUserId);

    // What the board is targeting right now, if anything — reset whenever the
    // active figure changes so a stale pick from the previous turn (or the
    // previous firefighter, mid multi-figure round) never lingers into it.
    const targetKey = `${displayedCurrentTurn}-${gs?.activeFirefighter ?? ''}`;
    const [mode, setModeRaw] = useResettingState<FiresOutBoardMode | null>(null, targetKey);
    const [carryOnMove, setCarryOnMove] = useResettingState(false, targetKey);
    // §11: a Fire Captain may direct another firefighter instead of their own
    // — the *index* of the figure being directed, or null for themselves.
    // An index rather than an owner id because a solitaire crew's figures
    // share one (§17.2 gap 3, resolveMover's own note), which is also what
    // lets a solo Fire Captain spend their command AP at all. Only ever set
    // while mode === 'move' (tap a crewmate's scoreboard pill, then a board
    // space), and cleared whenever the mode changes away from 'move' so it
    // can't linger into a door/chop/etc.
    const [directing, setDirecting] = useResettingState<number | null>(null, targetKey);
    function setMode(next: FiresOutBoardMode | null) {
        setModeRaw(next);
        if (next !== 'move') setDirecting(null);
    }

    // §11, §17.6 step 10: who a 'move' actually acts on — the Fire Captain
    // themselves, or the teammate they're directing (resolveMover,
    // FiresOutLogic.ts, mirrors Outbreak's Dispatcher/targetUserId).
    // Reachability, carry pickup and the AP cost preview all follow the
    // *mover*; only the AP itself is paid by the active firefighter.
    const mover = (directing !== null && gs?.firefighters[directing]) || activeFf;

    const carrying = !!mover?.carrying;
    const carryToggleKind = carryPickup(carrying, gs && mover ? gs.spaces[mover.space] : null);
    const showCarryToggle = carryToggleKind !== null;

    const experienced = gs?.ruleset === 'experienced';
    // Never directed — only 'move' can be (MODE_TARGETS).
    const vehicleHere = gs && activeFf ? vehicleAt(gs, activeFf) : null;

    const aim: Aim | null = gs && activeFf && mover && isMyTurn
        ? { gs, ff: activeFf, mover, carry: carrying || (showCarryToggle && carryOnMove) }
        : null;
    const targetCounts = targetCountsOf(aim, experienced);
    const validSpaces = new Set(aim && mode ? MODE_TARGETS[mode](aim) : []);

    // §11, §17.6 step 10: treat, on-site hazmat disposal and crew change all
    // target the active firefighter's own space (or nothing) rather than a
    // board click, so they're plain submit buttons in FiresOutActions
    // instead of arming the board — see that component's header comment.
    const showTreat = experienced && !!gs && !!activeFf && canTreat(gs.spaces, activeFf);
    const showDisposeHazmat = experienced && !!gs && !!activeFf && canDisposeHazmatOnSite(gs.spaces, activeFf);
    const showCrewChange = experienced && !!gs && !!activeFf && canCrewChange(gs.ruleset, activeFf, gs.engine);
    // §11: only a Fire Captain has anyone to direct, and only while picking
    // a move — tapping a teammate's scoreboard pill sets `directing`.
    const canDirect = isMyTurn && mode === 'move' && activeFf?.specialist === 'fireCaptain';

    function handleSpaceClick(space: number) {
        if (!mode) return;
        const command = new FiresOutAction();
        command.kind = mode;
        command.target = space;
        if (mode === 'move') {
            command.carry = carryOnMove;
            if (directing !== null) command.targetFirefighter = directing;
        }
        if (mode === 'drive' && vehicleHere) command.vehicle = vehicleHere;
        submitCommand(command, () => { setMode(null); }, `space:${space}`);
    }

    /** An action on the active figure's own space, sent from its button in FiresOutActions. */
    const sendOwnSpaceAction = (kind: 'treat' | 'disposeHazmat' | 'crewChange', specialist?: SpecialistId) =>
        submitCommand(Object.assign(new FiresOutAction(), { kind }, specialist ? { specialist } : {}), undefined, kind);

    // docs/undo.md: puts the board back as it was before the last action, so
    // whatever the board was armed for goes with it.
    function handleUndo() {
        submitCommand(new FiresOutUndo(), () => { setMode(null); endTurnHold.clear(); }, 'undo');
    }

    // The Advance Fire payoff screen (§17.6 step 7) — lives here, not inside
    // FiresOutActions, so it survives the endTurn command handing the turn
    // (and often activeFirefighter's owner) to someone else.
    const [advanceFireResult, setAdvanceFireResult] = useState<AdvanceFireDisplay | null>(null);

    // The "how to play" popup: shown automatically the first time this account
    // opens a Fires Out! match, and on demand from the game-options menu.
    const gameIntro = useGameIntro('firesout');

    // Sends the end of the turn now — "Pass now", the hold running out, or a tap
    // with nothing to take back. The End turn button itself goes through
    // `endTurnHold.endTurn(handleEndTurn)`.
    function handleEndTurn() {
        const command = new FiresOutAction();
        command.kind = 'endTurn';
        submitCommand(command, (response) => {
            setMode(null);
            endTurnHold.clear();
            setCarryOnMove(false);
            const advance = (response.outcome as IFiresOutEndTurnOutcome).advanceFire;
            if (advance) {
                // Named per figure rather than per owner: a solo crew's
                // knocked-down pawns are all the same player, so naming them
                // by owner read "You, You". The roster is fixed for the life
                // of a game (buildInitialFiresOutState builds it once and
                // nothing reorders it), so the board we were looking at when
                // the turn ended names the same figures the fire caught.
                setAdvanceFireResult(buildAdvanceFireDisplay(command.id, advance,
                    index => identityFor(index).name));
            }
        }, 'endTurn');
    }

    // §17.6 step 5: the crew roster is one pill per *figure*, so a solitaire
    // crew gets one each rather than one for the lot — which is why this goes
    // through reorderAllByIds rather than reorderByIds, whose one-item-per-id
    // Map would collapse the whole crew into a single pill. Seats are still
    // ordered with the viewer's own first (scoreboardSeatOrder), and figures
    // behind one seat keep the order their turns come round in.
    const scoreEntries: ScoreEntry[] = reorderAllByIds(
        (gs?.firefighters ?? []).map((ff, index) => ({ ff, index })),
        scoreboardSeatOrder(gameData, myUserId),
        entry => entry.ff.ownerId,
    )
        .map(({ ff, index }) => {
            const { name, colour } = identityFor(index);
            return {
                id: `ff-${index}`,
                name,
                color: colour,
                sub: crewLine(ff, experienced),
                score: ff.apLeft,
                // Every pill on a solo board is the viewer's, so the "your
                // seat" tint would say nothing there; the active ring is what
                // distinguishes them.
                isMe: !solo && ff.ownerId === myUserId,
                isActive: index === gs?.activeFirefighter,
                // §11: a Fire Captain picking a move may tap another
                // firefighter's pill here to direct them instead of moving
                // themselves (§17.6 step 10) — tapping it again returns
                // control to their own figure.
                onClick: canDirect && index !== gs?.activeFirefighter
                    ? () => setDirecting(directing === index ? null : index)
                    : undefined,
                highlighted: canDirect && directing === index,
            };
        });

    // Held back until the recap has answered, not just while `gs` is missing:
    // useTurnRecap's own fetch races the game-data fetch on mount, and whoever
    // answers first used to decide what got painted. A board that won that
    // race was live and clickable — and then, the moment the slower recap
    // request came back with something to show, this component's early
    // `recap.show` return replaced it (and any payoff screen an action on it
    // had just produced) out from under the player. Waiting for `recap`'s own
    // verdict before ever showing the board closes that window instead of
    // just outracing it.
    const showBoard = !!gs && !recap.loading;

    const abandoned = abandonedGameStatus(complete, gameData?.endReason, nameForUserId(gameData, gameData?.forfeitedBy));
    const teamEnding = gameData ? finishedGameCopy(gameData) : null;

    const subtitle = boardSubtitle(gameData, abandoned, complete && 'Game over',
        data => isMyTurn ? "Your turn" : `${nameForUserId(data, displayedCurrentTurn)}'s turn`);

    const menuOptions = boardMenuOptions(complete, endGame, recap);

    // Recap intro: a standalone welcome-back screen shown before the board
    // when it's our turn and moves happened while we were away.
    if (recap.show) {
        return (
            <TurnRecapScreen
                recap={recap.recap!}
                cta="See the fire →"
                onDismiss={recap.dismiss}
                viewerId={user?.id}
                onReact={recap.react}
            />
        );
    }

    return (
        <GameShell
            title="Fires Out!"
            subtitle={subtitle}
            options={gameData ? menuOptions : undefined}
            busy={submitting || loadingGame || nav.loading || recap.loading}
            log={{ entries: nav.displayedHistory, userIdList, viewerId: myUserId, onReact: nav.isLive ? historyReact : undefined }}
            chat={{ gameId, userIdList, usernameList }}
            className="ag-game--firesout"
            guide={firesOutGuide}
            intro={gameIntro}
        >
            <FcmTokenComp />

            {showBoard && (
                <>
                    <GameScoreboard entries={scoreEntries} />

                    <div className="ag-stat-row">
                        <Stat value={`${gs.rescued}/${VICTIMS_TO_WIN}`} label="rescued" />
                        <Stat value={`${gs.lost}/${VICTIMS_LOST_TO_LOSE}`} label="lost" />
                        <Stat value={`${totalDamage(gs.edges)}/${DAMAGE_TO_COLLAPSE}`} label="damage" />
                        <Stat value={gs.poiPoolCount} label="POI left" />
                        {gs.ruleset === 'experienced' && <Stat value={gs.hotspotReserve} label="hot spots left" />}
                    </div>

                    {!complete && (
                        <FiresOutBoard
                            spaces={gs.spaces}
                            edges={gs.edges}
                            firefighters={gs.firefighters}
                            userIdList={userIdList}
                            activeFirefighter={gs.activeFirefighter}
                            validSpaces={validSpaces}
                            onSpaceClick={isMyTurn && !submitting && !holdingEndTurn ? handleSpaceClick : undefined}
                            engine={experienced ? gs.engine : undefined}
                            ambulance={experienced ? gs.ambulance : undefined}
                        />
                    )}

                    {!complete && (
                        <ReadOnlyPanel readOnly={!isMyTurn}>
                            <FiresOutActions
                                apLeft={activeFf?.apLeft ?? 0}
                                bankedAp={activeFf?.bankedAp ?? 0}
                                mode={mode}
                                onModeChange={setMode}
                                targetCounts={targetCounts}
                                carryToggleKind={carryToggleKind}
                                carryOnMove={carryOnMove}
                                onCarryOnMoveChange={setCarryOnMove}
                                onEndTurn={() => endTurnHold.endTurn(handleEndTurn)}
                                holdDeadline={endTurnHold.holdDeadline}
                                submitting={submitting}
                                endTurnPending={pendingTarget === 'endTurn'}
                                canUndo={gs.canUndo}
                                onUndo={handleUndo}
                                undoPending={pendingTarget === 'undo'}
                                experienced={experienced}
                                specialist={activeFf?.specialist ?? 'generalist'}
                                directingName={directing !== null ? identityFor(directing).name : null}
                                showTreat={showTreat}
                                onTreat={() => sendOwnSpaceAction('treat')}
                                treatPending={pendingTarget === 'treat'}
                                showDisposeHazmat={showDisposeHazmat}
                                onDisposeHazmat={() => sendOwnSpaceAction('disposeHazmat')}
                                disposeHazmatPending={pendingTarget === 'disposeHazmat'}
                                showCrewChange={showCrewChange}
                                onCrewChange={specialist => sendOwnSpaceAction('crewChange', specialist)}
                                crewChangePending={pendingTarget === 'crewChange'}
                            />
                        </ReadOnlyPanel>
                    )}

                    {complete && (
                        <GameFinishBanner
                            message={abandoned ? abandoned.message : coopFinishMessage(gameData?.endReason === 'teamwin', gameData?.endDetail, teamEnding,
                                'The crew rescued everyone! 🎉', "The crew couldn't make it out in time.")}
                            gameId={gameId}
                            gameUrl="firesout"
                            usernameList={usernameList}
                            userIdList={userIdList}
                            myUserId={myUserId}
                            turnTimer={gameData?.turnTimer}
                            // A solo game has no invitees to pre-fill, so a
                            // plain rematch link landed on the crew form with
                            // nobody named and its button dead. Carry the
                            // mode and the crew size instead (§17.6 step 12).
                            extraParams={solo
                                ? { ...rematchFlag(FO_SOLO_PARAM, true), [FO_CREW_PARAM]: String(gs.firefighters.length) }
                                : undefined}
                        />
                    )}

                    {advanceFireResult && (
                        <FiresOutAdvanceFireResult
                            key={advanceFireResult.id}
                            result={advanceFireResult}
                            onDismiss={() => setAdvanceFireResult(null)}
                        />
                    )}

                    {recapAvailable && (
                        <TurnNavControls nav={nav as unknown as ReturnType<typeof useTurnNavigation>} canPlan={false} userIdList={userIdList} />
                    )}
                </>
            )}
        </GameShell>
    );
}
