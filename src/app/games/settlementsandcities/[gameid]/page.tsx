'use client'
import { use } from "react";
import { FcmTokenComp } from "@/components/FirebaseForeground";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { uuidString } from "@/utils/apiModels/GameDataApi";
import type { ISACGameDataResponse, ISACSpecificGameStateResponse } from "@/games/SettlementsAndCities/apiModels";
import { BOARD_TOPOLOGY, NO_RESOURCES, SAC_RESOURCES, calculateLongestRoad, isValidSettlementVertex, isValidSetupRoadEdge, legalRoadEdges } from "@/games/SettlementsAndCities/board";
import { SAC_EXPANSION_IDS, enabledExpansionNames, normaliseExpansions } from "@/games/SettlementsAndCities/expansions";
import { SAC_RANDOM_TILES_PARAM, SAC_DEV_CARD_META, SAC_DEV_CARD_ORDER, SAC_RESOURCE_EMOJI, sacCardTotal, sacRollChangeParts, type SACSpotKind } from "@/games/SettlementsAndCities/ui";
import SettlementsAndCitiesBoard from "@/games/SettlementsAndCities/components/SettlementsAndCitiesBoard";
import SettlementsAndCitiesActions, { SACBoardMode } from "@/games/SettlementsAndCities/components/SettlementsAndCitiesActions";
import SACTradeOffers from "@/games/SettlementsAndCities/components/SACTradeOffers";
import GameShell from "@/components/ui/GameShell";
import RollReadout from "@/components/ui/RollReadout";
import ReadOnlyPanel from "@/components/ui/ReadOnlyPanel";
import { GameOption } from "@/components/ui/GameOptionsMenu";
import GameScoreboard, { ScoreEntry } from "@/components/ui/GameScoreboard";
import GameFinishBanner from "@/components/ui/GameFinishBanner";
import { guide as settlementsAndCitiesGuide } from "@/games/SettlementsAndCities/guide";
import { tutorial as settlementsAndCitiesTutorial } from "@/games/SettlementsAndCities/tutorial";
import { tourOnScreen, tutorialRun } from "@/utils/ui/gameTutorials";
import TurnNavControls from "@/components/games/TurnNavControls";
import TurnRecapScreen from "@/components/games/TurnRecapScreen";
import { useAuthGuard } from "@/utils/hooks/useAuthGuard";
import { useTurnNavigation } from "@/utils/hooks/useTurnNavigation";
import { useTurnRecap } from "@/utils/hooks/useTurnRecap";
import { useEndGame } from "@/utils/hooks/useEndGame";
import { useGameData } from "@/utils/hooks/useGameData";
import { useGameIntro } from "@/utils/hooks/useGameIntro";
import { useArmedPick } from "@/utils/hooks/useArmedPick";
import { useHistoryReactions } from "@/utils/hooks/useHistoryReactions";
import { useSubmitCommand, type SubmitCommand } from "@/utils/hooks/useSubmitCommand";
import { playerColourForId } from "@/utils/ui/playerColours";
import { abandonedGameStatus, isPlayersTurn, nameForUserId, scoreboardSeatOrder } from "@/utils/ui/players";
import { rematchFlag } from "@/utils/ui/rematch";
import { pluralize } from "@/utils/ui/text";
import {
    type IGameCommand,
    SACPlaceSettlementSetup,
    SACPlaceRoadSetup,
    SACBuildSettlement,
    SACBuildRoad,
    SACBuildCity,
    SACMoveRobber,
} from "@/utils/apiModels/GameLogic";

const PLACEMENT_PROMPT: Partial<Record<SACBoardMode, string>> = {
    placeSettlementSetup: 'Tap a spot to place your settlement →',
    placeSettlement: 'Tap a spot to build a settlement →',
    placeCity: 'Tap a settlement to upgrade →',
    placeRoadSetup: 'Tap an edge to place your road →',
    placeRoad: 'Tap an edge to place a road →',
    moveRobber: 'Tap a hex to move the robber →',
};

type SACState = ISACSpecificGameStateResponse;

const ALL_VERTICES = Array.from({ length: BOARD_TOPOLOGY.numVertices }, (_, vid) => vid);

interface Placements { vertices?: number[]; edges?: number[]; hexes?: number[] }

// The spots a tap can land on, for each mode the board can be armed in.
const PLACEMENTS: Partial<Record<SACBoardMode, (gs: SACState, me: string) => Placements>> = {
    placeSettlementSetup: (gs) => ({ vertices: ALL_VERTICES.filter(vid => isValidSettlementVertex(vid, gs.vertices)) }),
    placeRoadSetup: (gs) => {
        const sv = gs.lastSetupSettlementVertex;
        return sv === null ? {} : { edges: BOARD_TOPOLOGY.vertexEdges[sv].filter(eid => isValidSetupRoadEdge(eid, sv, gs.edges)) };
    },
    placeSettlement: (gs, me) => ({
        vertices: ALL_VERTICES.filter(vid => isValidSettlementVertex(vid, gs.vertices)
            && BOARD_TOPOLOGY.vertexEdges[vid].some(eid => gs.edges[eid].hasRoad && gs.edges[eid].owner === me)),
    }),
    placeCity: (gs, me) => ({ vertices: ALL_VERTICES.filter(vid => gs.vertices[vid].building === 'settlement' && gs.vertices[vid].owner === me) }),
    placeRoad: (gs, me) => ({ edges: legalRoadEdges(me, gs.vertices, gs.edges) }),
    moveRobber: (gs) => ({ hexes: (gs.hexes ?? []).map((_, hid) => hid).filter(hid => hid !== gs.robberHexIndex) }),
};

/** The spots lit for a tap in `mode`. */
function placementsFor(gs: SACState, mode: SACBoardMode, me: string) {
    const found = PLACEMENTS[mode]?.(gs, me) ?? {};
    return { vertices: new Set(found.vertices), edges: new Set(found.edges), hexes: new Set(found.hexes) };
}

/** Nothing lit: the board isn't taking taps. Shared, and never changed. */
const NO_PLACEMENTS = { vertices: new Set<number>(), edges: new Set<number>(), hexes: new Set<number>() };

type SpotCommand<K extends string> = new () => IGameCommand & Record<K, number>;

// The command a tap on a vertex or an edge sends, for each mode that takes one.
const VERTEX_COMMANDS: Partial<Record<SACBoardMode, SpotCommand<'vertexId'>>> = {
    placeSettlementSetup: SACPlaceSettlementSetup,
    placeSettlement: SACBuildSettlement,
    placeCity: SACBuildCity,
};
const EDGE_COMMANDS: Partial<Record<SACBoardMode, SpotCommand<'edgeId'>>> = {
    placeRoadSetup: SACPlaceRoadSetup,
    placeRoad: SACBuildRoad,
};

/** Who a robber moved onto `hexId` steals from: the first opponent building on it who holds a card. */
function robberVictim(gs: SACState, hexId: number, me: string): string | null {
    for (const vid of BOARD_TOPOLOGY.hexVertices[hexId]) {
        const v = gs.vertices[vid];
        if (v.owner && v.owner !== me && v.building && (gs.playerStates[v.owner]?.resourceCount ?? 0) > 0) return v.owner;
    }
    return null;
}

// What the first-match tour needs to know, from the same booleans this page
// computes for its own subtitle. Setup and the main turn are split rather than
// folded into one "myTurn" (as Dice Cities, which has no setup phase, can do):
// the roll button doesn't exist during setup, so a step gated on turn
// ownership alone would point at nothing there. Special Build lets a player
// build without having rolled, so it counts toward `canBuild` the same way a
// roll does.
function tourFlags(gs: SACState | undefined, isMyTurn: boolean) {
    const canRoll = isMyTurn && gs?.phase !== 'setup';
    const canBuild = isMyTurn && ((gs?.hasRolled ?? false) || (gs?.specialBuildActive ?? false));
    return {
        setupPlacing: isMyTurn && gs?.phase === 'setup',
        canRoll,
        hasRolled: gs?.hasRolled ?? false,
        canBuild,
        // Neither the roll nor the build do-it step applies: either it isn't
        // your turn at all, or it is and you're still in setup. Either way
        // there's a real build list already on screen to point a general
        // "here's what a turn looks like" step at instead — the off-turn
        // preview every waiting player already gets, or this player's own
        // setup-turn preview below.
        turnOverview: !canRoll && !canBuild,
    };
}

// ── Top-bar status line ──────────────────────────────────────────────────
function turnLine(gs: SACState, isMyTurn: boolean, mover: string): React.ReactNode {
    if (gs.phase === 'setup') return <><b>Setup</b> · step {gs.setupStep + 1} · {isMyTurn ? 'your move' : `${mover}'s move`}</>;
    if (gs.specialBuildActive) {
        return isMyTurn
            ? <><span className="ag-hi">⚡ Special Build</span> · build or trade, then pass</>
            : <>⚡ Special Build · {mover}&apos;s move</>;
    }
    if (!isMyTurn) return <>{mover}&apos;s move</>;
    return gs.hasRolled
        ? <>You rolled <b>{gs.lastRoll}</b> · build or end turn</>
        : <><span className="ag-hi">Your move</span> · roll the dice</>;
}

interface Standing {
    abandoned: ReturnType<typeof abandonedGameStatus>;
    complete: boolean;
    won: boolean;
    winnerName: string;
}

function subtitleOf(gs: SACState | undefined, { abandoned, complete, won, winnerName }: Standing, isMyTurn: boolean, mover: string): React.ReactNode {
    if (!gs) return 'Loading…';
    if (abandoned) return abandoned.subtitle;
    if (complete) return won ? '🏆 You won!' : `${winnerName} won`;
    const turnText = turnLine(gs, isMyTurn, mover);
    const expansionNames = enabledExpansionNames(normaliseExpansions(gs.expansions));
    return expansionNames.length > 0 ? <>{turnText} · {expansionNames.join(' + ')}</> : turnText;
}

// ── Scoreboard entries ───────────────────────────────────────────────────
interface Seating {
    gs: SACState;
    me: string;
    currentTurn: string;
    complete: boolean;
    colour: (owner: string | null) => string;
}

function scoreEntryOf(userId: string, { gs, me, currentTurn, complete, colour }: Seating): ScoreEntry[] {
    const ps = gs.playerStates?.[userId];
    if (!ps) return [];
    const isLongestRoad = gs.longestRoadOwner === userId;
    const isLargestArmy = gs.largestArmyOwner === userId;
    const roadLength = calculateLongestRoad(userId, gs.vertices, gs.edges);
    // A held bonus is its emoji alone, here and in the breakdown below:
    // the pill is a fixed width, and "🛣️ LR - ⚔️ LA" spelled out was the
    // one line too long for it. What each mark means is on the figure it
    // sits beside once expanded — "4 Knights ⚔️", "9 Segments 🛣️".
    const bonuses = `${isLongestRoad ? '🛣️' : ''}${isLargestArmy ? '⚔️' : ''}`;
    return [{
        id: userId,
        name: userId === me ? 'You' : ps.username,
        color: colour(userId),
        // Collapsed: total card count plus whichever bonuses this player
        // holds. `GameScoreboard` swaps this out for `detail` once expanded,
        // so all four figures below still belong here too.
        sub: [pluralize(ps.resourceCount + ps.devCardCount, 'card'), bonuses].filter(Boolean).join(' - '),
        detail: (
            <>
                <div>{pluralize(ps.resourceCount, 'Res Card')}</div>
                <div>{pluralize(ps.devCardCount, 'Dev Card')}</div>
                <div>{pluralize(ps.knightsPlayed, 'Knight')}{isLargestArmy ? ' ⚔️' : ''}</div>
                <div>{pluralize(roadLength, 'Segment')}{isLongestRoad ? ' 🛣️' : ''}</div>
            </>
        ),
        score: <>{ps.visibleVP}<span className="ag-score-vp-target">/{gs.victoryTarget ?? 10}</span></>,
        isMe: userId === me,
        isActive: userId === currentTurn && !complete,
    }];
}

// ── This turn's roll ─────────────────────────────────────────────────────
// The dice and what they paid, as a panel under the board. `lastRoll` is
// cleared when the turn passes — unless the turn ended with nothing its
// player could have done, in which case it rides into the next one rather
// than vanishing in the same instant. Which viewer is allowed to see that is
// decided on the server (gameStateToResponse), so there's nothing to check
// for here.
//
// The payout line is left off entirely when nothing is recorded against the
// roll: a game whose last roll predates `lastRollChanges` has none, and
// "Rolled 8" on its own is true where "nobody collected" would not be.
function rollSublineOf(gs: SACState, rollParts: string[]): string {
    return [
        gs.lastRoll === 7
            ? ['the robber is on the move', ...rollParts].join(' · ')
            : rollParts.join(', '),
        // True of a turn the game ended and one its player tapped End turn on —
        // the roll is held over for the same reason either way, and saying
        // "ended automatically" would be wrong for half of them.
        gs.lastRollAutoEnded ? 'there was nothing left to build, buy or trade' : null,
    ].filter(Boolean).join(' · ');
}

// ── Your hand ────────────────────────────────────────────────────────────
function YourHand({ gs, me }: { gs: SACState; me: string }) {
    const mine = gs.playerStates?.[me];
    if (!mine) return null;
    const devCards = gs.playerDevCards?.[me];
    const newDevCards = gs.playerNewDevCards?.[me];
    const devCount = sacCardTotal(devCards);
    return (
        <div className="ag-hand" data-tour="sac-hand">
            <div className="ag-hand-head">
                <span className="ag-hand-title">Your hand · {pluralize(mine.resourceCount ?? 0, 'card')}</span>
                {devCount > 0 && (
                    <span className="ag-hand-note">🃏 {pluralize(devCount, 'dev card')}</span>
                )}
            </div>
            <div className="ag-hand-cards">
                {SAC_RESOURCES.map(r => {
                    const n = (mine.resources ?? NO_RESOURCES)[r];
                    return (
                        <div key={r} className={`ag-hand-card${n === 0 ? ' ag-hand-card--empty' : ''}`}>
                            <div className="ag-hand-emoji">{SAC_RESOURCE_EMOJI[r]}</div>
                            <div className="ag-hand-count">{n}</div>
                        </div>
                    );
                })}
            </div>

            {(devCount > 0 || sacCardTotal(newDevCards) > 0) && (
                <div className="ag-hand-devs">
                    {SAC_DEV_CARD_ORDER.map(card => {
                        const meta = SAC_DEV_CARD_META[card];
                        const fresh = newDevCards?.[card] ?? 0;
                        const total = (devCards?.[card] ?? 0) + fresh;
                        if (total === 0) return null;
                        return (
                            <span key={card} className="ag-devchip" title={meta.blurb}>
                                <span className="ag-devchip-emoji">{meta.emoji}</span>
                                <span className="ag-devchip-name">{meta.name}</span>
                                <span className="ag-devchip-count">{total}</span>
                                {fresh > 0 && <span className="ag-devchip-new" title="Bought this turn — playable next turn">+{fresh} new</span>}
                            </span>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

export default function GameSettlementsAndCities({ params }: { params: Promise<{ gameid: uuidString }> }) {
    const pathName = usePathname();
    console.log(`GET ${pathName}`);
    const { user } = useAuthGuard();
    // The board spot we last tapped; only meaningful while its command is in flight.
    const [tappedSpot, setTappedSpot] = useState<{ kind: SACSpotKind; id: number } | null>(null);

    const { gameid } = use(params);
    const gameId = gameid;

    const { gameData, setGameData, getGameData, loading: loadingGame } = useGameData<ISACGameDataResponse>(gameId);
    // The build or robber move armed for a tap on the board. Trade offers land
    // on anyone's turn, so it disarms whenever the board moves under it
    // (docs/out-of-turn-actions.md §5.8), as well as when the turn passes.
    const [armedMode, setArmedMode] = useArmedPick<SACBoardMode>(gameData?.currentTurn ?? '', gameData?.gameState?.commandCount);
    const boardMode: SACBoardMode = armedMode ?? 'idle';
    const setBoardMode = (mode: SACBoardMode) => setArmedMode(mode === 'idle' ? null : mode);
    const historyReact = useHistoryReactions(gameId, user?.id, setGameData, getGameData);

    const { submitCommand: sendCommand, submitting, pendingTarget } = useSubmitCommand<ISACGameDataResponse>(gameId, user, setGameData, getGameData, gameData);
    const submitCommand: SubmitCommand = (command, callback, target) =>
        sendCommand(command, (data) => {
            setBoardMode('idle');
            callback?.(data);
        }, target);

    // Turn recap: replay past turns and render the reconstructed board read-only.
    // While reviewing (nav not live) `gs` is the historical snapshot rather than
    // the live state, and interactive controls are disabled.
    const live = {
        specificGameState: gameData?.specificGameState,
        currentTurn: gameData?.currentTurn ?? "",
        complete: gameData?.complete ?? false,
        winner: gameData?.winner ?? "",
        history: gameData?.gameState?.history ?? [],
    };
    const nav = useTurnNavigation<ISACSpecificGameStateResponse>(gameId, live);
    const recapAvailable = gameData?.recapAvailable ?? false;

    // "Since you were last here": on open, if opponents moved since our last turn,
    // show the recap intro before the board. Dismissing (or the CTA) reveals it.
    const recap = useTurnRecap(gameId, { viewerId: user?.id, setGameData, getGameData });
    const { endGame } = useEndGame(gameId);

    // The "how to play" popup: shown automatically the first time this account
    // opens a Settlements & Cities match, and on demand from the game-options menu.
    const gameIntro = useGameIntro('settlementsandcities');

    const gs = nav.displayedState;
    const complete = nav.displayedComplete;
    // Only the live active player can act; reviewing a past turn is read-only.
    const isMyTurn = isPlayersTurn(nav.isLive, user, gameData?.currentTurn);
    const myUserId = user?.id ?? '';

    // The first-match tour: gated to a live, unfinished board (a finished or
    // turn-by-turn-reviewed one gets no tour).
    const tour = tourFlags(gs, isMyTurn);
    const tutorial = tutorialRun(settlementsAndCitiesTutorial, tour, { active: nav.isLive && !complete });

    // While the tour is up on this player's own setup turn, the actions
    // panel shows an inert preview of the build list under the placement
    // button — normally there's nothing there yet for the "Your turn" step
    // to point at. Gated on `gameIntro.tutorialOpen` rather than the tour's
    // *current* step (not observable from here — that lives inside
    // useTutorialRun, owned by GameShell): coarser than ideal, so the
    // preview is already on screen a few steps before "Your turn" explains
    // it, but cheaper than piping the current step back out of the shell
    // for one game's sake.
    const tutorialPreview = tourOnScreen(tutorial, gameIntro) && tour.setupPlacing;

    // owner userId → colour, following the persistent userIdList ordering.
    // playerColourForId already answers a null/unknown owner with the neutral
    // ink token, so no local grey fallback is needed.
    const usernameList = gameData?.usernameList ?? [];
    const userIdList = gameData?.userIdList ?? [];
    const colorForOwner = (owner: string | null): string => playerColourForId(owner, userIdList);
    const scoreboardOrder = scoreboardSeatOrder(gameData, myUserId);

    // While a placement is in flight the board goes quiet — the only thing left
    // lit is the pending spot, wearing the piece it's about to become.
    const takesTaps = isMyTurn && !complete && !submitting;
    const valid = takesTaps && gs ? placementsFor(gs, boardMode, myUserId) : NO_PLACEMENTS;

    // Board click handlers
    const handleVertexClick = (vertexId: number) => {
        if (!isMyTurn || !gs) return;
        setTappedSpot({ kind: 'vertex', id: vertexId });
        const Command = VERTEX_COMMANDS[boardMode];
        if (Command) submitCommand(Object.assign(new Command(), { vertexId }));
    };

    const handleEdgeClick = (edgeId: number) => {
        if (!isMyTurn || !gs) return;
        setTappedSpot({ kind: 'edge', id: edgeId });
        const Command = EDGE_COMMANDS[boardMode];
        if (Command) submitCommand(Object.assign(new Command(), { edgeId }));
    };

    const handleHexClick = (hexId: number) => {
        if (!isMyTurn || !gs || boardMode !== 'moveRobber') return;
        setTappedSpot({ kind: 'hex', id: hexId });
        const cmd = new SACMoveRobber();
        cmd.hexId = hexId;
        cmd.stealFromUserId = robberVictim(gs, hexId, myUserId);
        submitCommand(cmd);
    };

    // The tapped spot only wears its ghost piece while the command is in flight,
    // so this clears itself as soon as the command resolves.
    const pendingSpot = submitting && tappedSpot
        ? { ...tappedSpot, colour: colorForOwner(myUserId) }
        : null;

    const displayedWinner = nav.displayedWinner;
    const displayedCurrentTurn = nav.displayedCurrentTurn;

    const playerName = (userId?: string): string => nameForUserId(gameData, userId);
    const winnerName = playerName(displayedWinner);

    const currentUserWon = complete && user?.id !== undefined && user.id === displayedWinner;
    const abandoned = abandonedGameStatus(complete, gameData?.endReason, playerName(gameData?.forfeitedBy));
    const enabledExpansionIds = gs ? SAC_EXPANSION_IDS.filter(id => normaliseExpansions(gs.expansions)[id]) : [];

    const subtitle = subtitleOf(gs, { abandoned, complete, won: currentUserWon, winnerName }, isMyTurn, playerName(displayedCurrentTurn));
    const seating: Seating | null = gs ? { gs, me: myUserId, currentTurn: displayedCurrentTurn, complete, colour: colorForOwner } : null;
    const scoreEntries = seating ? scoreboardOrder.flatMap(userId => scoreEntryOf(userId, seating)) : [];
    const rollParts = sacRollChangeParts(gs?.lastRollChanges, (userId) =>
        userId === myUserId ? 'You' : playerName(userId));

    const menuOptions: GameOption[] = [
        ...(recap.hasRecap ? [{
            key: 'recap',
            label: 'Show last recap',
            icon: '🔁',
            onClick: recap.reshow,
        }] : []),
        ...(!complete ? [{
            key: 'end',
            label: 'End game',
            icon: '🏳️',
            danger: true,
            onClick: endGame,
        }] : []),
    ];

    // Recap intro: a standalone welcome-back screen shown before the board when
    // it's our turn and moves happened while we were away.
    if (recap.show) {
        return (
            <TurnRecapScreen
                recap={recap.recap!}
                cta="Take your turn →"
                onDismiss={recap.dismiss}
                viewerId={user?.id}
                onReact={recap.react}
            />
        );
    }

    return (
        <GameShell title="Settlements & Cities" subtitle={subtitle} options={gs ? menuOptions : undefined} busy={submitting || loadingGame || nav.loading} log={{ entries: nav.displayedHistory, userIdList, oldestFirst: true, viewerId: myUserId, onReact: nav.isLive ? historyReact : undefined }} chat={{ gameId, userIdList, usernameList }} guide={settlementsAndCitiesGuide} tutorial={tutorial} intro={gameIntro}>
            <FcmTokenComp />

            {scoreEntries.length > 0 && <GameScoreboard entries={scoreEntries} />}

            {complete && (
                <GameFinishBanner
                    message={abandoned
                        ? abandoned.message
                        : currentUserWon ? 'You won! 🎉' : `${winnerName} won! Better luck next time.`}
                    gameId={gameId}
                    gameUrl="settlementsandcities"
                    usernameList={usernameList}
                    userIdList={userIdList}
                    myUserId={myUserId}
                    turnTimer={gameData?.turnTimer}
                    extraParams={{
                        expansions: enabledExpansionIds.join(','),
                        ...rematchFlag(SAC_RANDOM_TILES_PARAM, gs?.randomTiles === true),
                    }}
                />
            )}

            {gs && (
                <>
                    <div className="ag-board-area">
                        <SettlementsAndCitiesBoard
                            hexes={gs.hexes}
                            vertices={gs.vertices}
                            edges={gs.edges}
                            harbors={gs.harbors}
                            robberHexIndex={gs.robberHexIndex}
                            colorForOwner={colorForOwner}
                            onVertexClick={takesTaps ? handleVertexClick : undefined}
                            onEdgeClick={takesTaps ? handleEdgeClick : undefined}
                            onHexClick={takesTaps ? handleHexClick : undefined}
                            validVertices={valid.vertices}
                            validEdges={valid.edges}
                            validHexes={valid.hexes}
                            placementPrompt={boardMode !== 'idle' && !submitting ? PLACEMENT_PROMPT[boardMode] ?? null : null}
                            pendingSpot={pendingSpot}
                        />
                    </div>

                    {gs.lastRoll !== null && gs.lastRollDie1 !== null && gs.lastRollDie2 !== null && (
                        <RollReadout
                            className="ag-roll--spaced"
                            values={[gs.lastRollDie1, gs.lastRollDie2]}
                            headline={`Rolled ${gs.lastRoll}`}
                            sub={rollSublineOf(gs, rollParts) || undefined}
                        />
                    )}

                    {!complete && <YourHand gs={gs} me={myUserId} />}

                    {/* Live only: offers are posted and taken on anyone's turn,
                        but never on a turn under review. */}
                    {nav.isLive && !complete && gs.phase === 'main' && (
                        <SACTradeOffers
                            gs={gs}
                            myUserId={myUserId}
                            currentTurn={gameData?.currentTurn ?? ''}
                            playerName={playerName}
                            submitCommand={submitCommand}
                            pendingTarget={pendingTarget}
                        />
                    )}

                    {!complete && (
                        <ReadOnlyPanel readOnly={!isMyTurn}>
                            <SettlementsAndCitiesActions
                                gs={gs}
                                myUserId={myUserId}
                                boardMode={boardMode}
                                setBoardMode={setBoardMode}
                                submitCommand={submitCommand}
                                pendingTarget={pendingTarget}
                                readOnly={!isMyTurn}
                                tutorialPreview={tutorialPreview}
                            />
                        </ReadOnlyPanel>
                    )}

                    {recapAvailable && (
                        <TurnNavControls nav={nav as unknown as ReturnType<typeof useTurnNavigation>} canPlan={false} userIdList={userIdList} />
                    )}
                </>
            )}
        </GameShell>
    );
}
