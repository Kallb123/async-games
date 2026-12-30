'use client'
import { use, useMemo, useState } from "react";
import { FcmTokenComp } from "@/components/FirebaseForeground";
import { usePathname } from "next/navigation";
import { uuidString } from "@/utils/apiModels/GameDataApi";
import type { ITrainTimeGameDataResponse, ITrainTimeSpecificGameStateResponse } from "@/games/TrainTime/apiModels";
import {
    ClaimContext,
    LONG_HAUL_BONUS,
    ROUTES,
    TRAINS_PER_PLAYER,
    TrainTimeCardColour,
    claimableRouteIds,
    longestRun,
    routeName,
    totalScore,
} from "@/games/TrainTime/board";
import TrainTimeBoard from "@/games/TrainTime/components/TrainTimeBoard";
import TrainTimeActions, { TrainTimeAction } from "@/games/TrainTime/components/TrainTimeActions";
import TrainTimeClaimSheet from "@/games/TrainTime/components/TrainTimeClaimSheet";
import TrainTimeTicketSheet from "@/games/TrainTime/components/TrainTimeTicketSheet";
import TrainTimeTicketPanel, { TrainTimeTicketGroup } from "@/games/TrainTime/components/TrainTimeTicketPanel";
import TrainTimeScoreSheet, { TrainTimeScoreRow } from "@/games/TrainTime/components/TrainTimeScoreSheet";
import GameShell from "@/components/ui/GameShell";
import { boardMenuOptions, boardSubtitle, winnerLine } from "@/utils/ui/gameShell";
import ReadOnlyPanel from "@/components/ui/ReadOnlyPanel";
import GameScoreboard, { ScoreEntry } from "@/components/ui/GameScoreboard";
import GameFinishBanner from "@/components/ui/GameFinishBanner";
import Stat from "@/components/ui/Stat";
import { guide as trainTimeGuide } from "@/games/TrainTime/guide";
import TurnNavControls from "@/components/games/TurnNavControls";
import TurnRecapScreen from "@/components/games/TurnRecapScreen";
import { useAuthGuard } from "@/utils/hooks/useAuthGuard";
import { useEndGame } from "@/utils/hooks/useEndGame";
import { useGameData } from "@/utils/hooks/useGameData";
import { useGameIntro } from "@/utils/hooks/useGameIntro";
import { useHistoryReactions } from "@/utils/hooks/useHistoryReactions";
import { useSubmitCommand } from "@/utils/hooks/useSubmitCommand";
import { useResettingState } from "@/utils/hooks/useResettingState";
import { liveGameView, useTurnNavigation } from "@/utils/hooks/useTurnNavigation";
import { useTurnRecap } from "@/utils/hooks/useTurnRecap";
import { TrainTimeClaimRoute, TrainTimeDrawTickets, TrainTimeKeepTickets } from "@/utils/apiModels/GameLogic";
import { TRACK_PALETTE } from "@/games/TrainTime/ui";
import { playerColour, playerColourForId } from "@/utils/ui/playerColours";
import { pluralize } from "@/utils/ui/text";
import { abandonedGameStatus, isPlayersTurn, nameForUserId, reorderByIds, scoreboardSeatOrder } from "@/utils/ui/players";

// Trains at or below this leave a player one big route from ending the game —
// the standings ring them so everybody can see the clock running down.
const LOW_TRAINS = 6;

type TTState = ITrainTimeSpecificGameStateResponse;

/** What the player is being asked for this turn, besides an ordinary move. */
interface TurnAsk {
    isMyTurn: boolean;
    /** A claim holding the turn open for its undo window (docs/undo.md §5). */
    holdOpen: boolean;
    /** Tickets on offer, to keep or return. */
    ticketChoice: boolean;
    /** The tickets on offer are the opening deal. */
    settingUp: boolean;
    /** The route the claim sheet is open on, if it is. */
    claimSheetRoute: (typeof ROUTES)[number] | null;
}

// ── Top-bar status line ──────────────────────────────────────────────────
function turnLine(gs: TTState, ask: TurnAsk, mover: string): React.ReactNode {
    if (ask.ticketChoice) return ask.settingUp ? 'Setup · keep your tickets' : 'Destination tickets';
    if (ask.claimSheetRoute) return `Claim route · ${routeName(ask.claimSheetRoute)}`;
    const lastLap = gs.finalRoundPending ? ' · last lap' : '';
    if (ask.holdOpen) return <>Route claimed{lastLap}</>;
    return ask.isMyTurn
        ? <>Your move · <span className="ag-hi">one action</span>{lastLap}</>
        : <>{mover}&apos;s move{lastLap}</>;
}

/** What the map's tag says on the player's own turn: what the turn still wants of them. */
function boardTagOf(gs: TTState, ask: TurnAsk, claimable: number): string {
    if (ask.holdOpen) return '🚂 claimed — undo, or pass the turn';
    if (ask.ticketChoice) return `🎫 keep at least ${gs.myTicketsToKeep}`;
    if (gs.myDrawsThisTurn > 0) return '🃏 one more card to take';
    return claimable > 0 ? `◆ ${pluralize(claimable, 'route')} claimable` : '◆ nothing claimable — draw cards';
}

/** What the finish banner says of a game played out: a shared win, the viewer's, or who built the better network. */
function finishMessageOf(sharedWin: boolean, won: boolean, winnerName: string): string {
    if (sharedWin) return 'A dead heat — the win is shared. 🤝';
    return won ? 'You won! 🎉' : `${winnerName} built the better network.`;
}

/** The ticket strip: one bar per ticket, sized by what it's worth. */
function TicketBars({ tickets }: { tickets: TTState['myTickets'] }) {
    if (tickets.length === 0) return <span className="ag-tt-stat-suffix">none yet</span>;
    return (
        <span className="ag-tt-ticket-bars">
            {tickets.map(ticket => (
                <span
                    key={ticket.id}
                    className={`ag-tt-ticket-bar${ticket.complete ? ' ag-tt-ticket-bar--done' : ''}`}
                    style={{ flex: ticket.points }}
                />
            ))}
        </span>
    );
}

export default function GameTrainTime({ params }: { params: Promise<{ gameid: uuidString }> }) {
    const pathName = usePathname();
    console.log(`GET ${pathName}`);
    const { user } = useAuthGuard();
    const [showTickets, setShowTickets] = useState(false);

    const { gameid } = use(params);
    const gameId = gameid;

    const { gameData, setGameData, getGameData, loading: loadingGame } = useGameData<ITrainTimeGameDataResponse>(gameId);
    const historyReact = useHistoryReactions(gameId, user?.id, setGameData, getGameData);
    const { submitCommand, submitting, pendingTarget } = useSubmitCommand<ITrainTimeGameDataResponse>(gameId, user, setGameData, getGameData, gameData);
    const { endGame } = useEndGame(gameId);

    // Turn review steps back through the match's real actions (one per played
    // command, not one per turn); the board, the standings and the log all
    // render whichever point is being viewed.
    const nav = useTurnNavigation<ITrainTimeSpecificGameStateResponse>(gameId, liveGameView(gameData));

    // "Since you were last here": on open, if turns elapsed since our last move,
    // show the recap intro before the board. Dismissing (or the CTA) reveals it.
    const recap = useTurnRecap(gameId, { viewerId: user?.id, setGameData, getGameData });

    // Games dealt before the starting snapshot existed can't be replayed, so
    // they never offer the review controls.
    const recapAvailable = gameData?.recapAvailable ?? false;

    // The "how to play" popup: shown automatically the first time this account
    // opens a Train Time match, and on demand from the game-options menu.
    const gameIntro = useGameIntro('traintime');

    const gs = nav.displayedState;
    const complete = nav.displayedComplete;
    const displayedCurrentTurn = nav.displayedCurrentTurn;
    // Reviewing a past turn is read-only, so every interactive path hangs off
    // this rather than off whose turn it is.
    const isMyTurn = isPlayersTurn(nav.isLive, user, displayedCurrentTurn) && !complete;
    // docs/undo.md §5: a claim holds the turn open for its own undo window,
    // with the turn's one action already spent — the map offers nothing to
    // claim, and TrainTimeActions swaps its picker for Pass now / Undo.
    // `autoEndTurnAt` only ever reaches the claimer, so this is never true
    // off-turn.
    const holdOpen = !!gs?.autoEndTurnAt;
    const myUserId = user?.id ?? '';
    const usernameList = useMemo(() => gameData?.usernameList ?? [], [gameData?.usernameList]);
    const userIdList = useMemo(() => gameData?.userIdList ?? [], [gameData?.userIdList]);
    const playerCount = usernameList.length;
    const me = gs?.playerStates[myUserId];

    // Everything the player picked for this turn resets when the turn moves on
    // or a route goes off the board under them.
    const turnKey = `${displayedCurrentTurn}:${gs?.routeOwners.filter(Boolean).length}`;
    const [selectedRouteId, setSelectedRouteId] = useResettingState<number | null>(null, turnKey);
    const [action, setAction] = useResettingState<TrainTimeAction>('draw', turnKey);
    const [claiming, setClaiming] = useResettingState(false, `${turnKey}:${selectedRouteId}`);
    // Which tickets are being kept on the keep-or-return sheet, and which one is
    // being read in the tickets panel. Both light their cities up on the map;
    // closing the panel, like the turn moving on, puts the lit one out.
    const [keeping, setKeeping] = useResettingState<number[]>([], turnKey);
    const [openTicketId, setOpenTicketId] = useResettingState<number | null>(null, `${turnKey}:${showTickets}`);

    // One claim context for the screen — the board highlights from it and the
    // claim sheet prices against it.
    const claimContext: ClaimContext | null = useMemo(() => {
        if (!gs || !me) return null;
        return { routeOwners: gs.routeOwners, playerCount, hand: gs.myHand, trains: me.trains, playerId: myUserId };
    }, [gs, me, myUserId, playerCount]);

    // A draw already started this turn is one action, so nothing is claimable
    // until it finishes.
    const claimableRoutes = useMemo(
        () => (claimContext && isMyTurn && !holdOpen && gs?.myDrawsThisTurn === 0 ? claimableRouteIds(claimContext) : new Set<number>()),
        [claimContext, isMyTurn, holdOpen, gs?.myDrawsThisTurn],
    );

    const playerName = (userId?: string): string => nameForUserId(gameData, userId);
    const currentTurnUsername = playerName(displayedCurrentTurn);
    const displayedWinner = nav.displayedWinner;
    const currentUserWon = complete && !!user?.id && user.id === displayedWinner;
    const sharedWin = complete && displayedWinner === '';
    const abandoned = abandonedGameStatus(complete, gameData?.endReason, playerName(gameData?.forfeitedBy));

    const claimRoute = (payment: TrainTimeCardColour[]) => {
        if (selectedRouteId === null) return;
        const command = new TrainTimeClaimRoute();
        command.routeId = selectedRouteId;
        command.cards = payment;
        submitCommand(command, () => setSelectedRouteId(null), 'claim');
    };

    const keepTickets = (ticketIds: number[]) => {
        const command = new TrainTimeKeepTickets();
        command.keep = ticketIds;
        // Kept tickets move into the panel, where they'd otherwise still read as
        // picked — the choice is over, so the picks go with it.
        submitCommand(command, () => setKeeping([]), 'keep-tickets');
    };

    const toggleKeep = (ticketId: number) =>
        setKeeping(keeping.includes(ticketId) ? keeping.filter(id => id !== ticketId) : [...keeping, ticketId]);

    function selectRoute(routeId: number) {
        setSelectedRouteId(routeId);
        setAction('claim');
    }

    // ── What the player is being asked for ───────────────────────────────────
    // Claiming gets a screen of its own (design 14b); the ticket choice takes
    // the action panel instead, because the map is what a ticket is judged
    // against. Either way it has to be answered before the turn moves on.
    const claimSheetRoute = claiming && selectedRouteId !== null ? ROUTES[selectedRouteId] : null;
    const ticketChoice = isMyTurn && (gs?.myPendingTickets.length ?? 0) > 0;
    // Nobody finishes setup holding no tickets, so an empty pile means this
    // offer is the opening deal — the same rule the server scores it by.
    const settingUp = (me?.ticketCount ?? 0) === 0;

    const ask: TurnAsk = { isMyTurn, holdOpen, ticketChoice, settingUp, claimSheetRoute };
    const subtitle = boardSubtitle(gs, abandoned,
        complete && (sharedWin ? '🤝 Shared win' : winnerLine(currentUserWon, playerName(displayedWinner))),
        gs => turnLine(gs, ask, currentTurnUsername));

    // ── Players ──────────────────────────────────────────────────────────────
    // The join-order base every per-player list here builds on. The final
    // score sheet reads it directly (it re-sorts by score itself, so seating
    // order doesn't matter); the scoreboard, legend and ticket reveal instead
    // read scoreboardPlayers below, the same list reordered viewer-first.
    const players = gs
        ? userIdList.flatMap((userId, i) => {
            const ps = gs.playerStates[userId];
            return ps
                ? [{ userId, username: ps.username, ps, colour: playerColour(i), isMe: userId === myUserId }]
                : [];
        })
        : [];

    // ── The Long Haul race (§7) ──────────────────────────────────────────────
    // Claimed routes are public, so every player's longest continuous run is
    // too. The board sends them live; the bonus itself isn't settled until the
    // game is scored.
    const myRun = me?.longestRun ?? 0;
    const bestRun = Math.max(0, ...players.map(({ ps }) => ps.longestRun));
    // What claiming the selected route would do to that run, so the claim sheet
    // can price the bonus alongside the points.
    const runAfterClaim = useMemo(() => {
        if (!gs || selectedRouteId === null) return myRun;
        const owners = [...gs.routeOwners];
        owners[selectedRouteId] = myUserId;
        return longestRun(owners, myUserId);
    }, [gs, selectedRouteId, myUserId, myRun]);

    // The scoreboard seats the viewer first, then follows the real turn order.
    // Colours stay tied to each player's `players` entry (join-order index) so
    // they don't shift when the display order does.
    const scoreboardPlayers = reorderByIds(players, scoreboardSeatOrder(gameData, myUserId), p => p.userId);

    const scoreEntries: ScoreEntry[] = scoreboardPlayers.map(({ userId, username, ps, colour, isMe }) => {
        const isActive = userId === displayedCurrentTurn && !complete;
        return {
            id: userId,
            name: isMe ? 'You' : username,
            color: colour,
            sub: `${ps.trains} tr. · 🃏 ${ps.handCount}`,
            // The ticket swing and the Long Haul bonus are both 0 until the
            // game is scored, so this is route points during play and the
            // final total afterwards.
            score: totalScore(ps),
            isMe,
            isActive,
            warn: ps.trains <= LOW_TRAINS && !complete,
        };
    });

    const menuOptions = boardMenuOptions(complete, endGame, recap);

    const myTickets = gs?.myTickets ?? [];
    const ticketsDone = myTickets.filter(t => t.complete).length;

    // A game that was abandoned or ended early is complete without ever having
    // been scored, so the reveal keys off the scoring flag, not completion.
    const scored = gs?.scored ?? false;

    // Tickets are secret while the game runs and face-up once it's scored (§10).
    const ticketGroups: TrainTimeTicketGroup[] = scored
        ? scoreboardPlayers.flatMap(({ username, ps, isMe }): TrainTimeTicketGroup[] => (
            ps.tickets
                ? [{ title: isMe ? 'Your tickets' : `${username}’s tickets`, tickets: ps.tickets }]
                : []
        ))
        : [{ title: 'Your tickets', tickets: myTickets }];

    // The cities lit up on the map: both ends of every ticket picked out right
    // now, whether that's a keep on the ticket sheet or one opened in the panel.
    // A stale pick can't match anything, so putting a ticket down puts its
    // cities out with it.
    const highlightedCities = new Set(
        [...(gs?.myPendingTickets ?? []), ...ticketGroups.flatMap(group => group.tickets)]
            .filter(ticket => ticket.id === openTicketId || keeping.includes(ticket.id))
            .flatMap(ticket => [ticket.cityA, ticket.cityB]));

    // The end-of-game breakdown. Who won is the server's call, not the sheet's.
    const scoreRows: TrainTimeScoreRow[] = scored
        ? players.map(({ ps, colour, isMe }) => ({
            player: ps,
            colour,
            isMe,
            isWinner: !!displayedWinner && ps.userId === displayedWinner,
        }))
        : [];

    // The same turn sheet either way: on your turn it is the thing you play
    // with, off it the hand and the face-up cards to plan against (readOnly
    // drops the picker, ReadOnlyPanel takes the rest out of play).
    const turnSheet = gs && (
        <TrainTimeActions
            gs={gs}
            myUserId={myUserId}
            action={action}
            setAction={setAction}
            selectedRouteId={selectedRouteId}
            onClaim={() => setClaiming(true)}
            claimableCount={claimableRoutes.size}
            onDrawTickets={() => submitCommand(new TrainTimeDrawTickets(), undefined, 'tickets')}
            submitCommand={submitCommand}
            pendingTarget={pendingTarget}
            readOnly={!isMyTurn}
        />
    );

    const boardTag = gs && isMyTurn && !complete ? boardTagOf(gs, ask, claimableRoutes.size) : null;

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
        <GameShell
            title="Train Time"
            subtitle={subtitle}
            right={claimSheetRoute
                ? <button type="button" className="ag-game-topbar-btn" aria-label="Close" onClick={() => setClaiming(false)}>✕</button>
                : undefined}
            options={gs ? menuOptions : undefined}
            busy={submitting || loadingGame || nav.loading}
            log={{ entries: nav.displayedHistory, userIdList, viewerId: myUserId, onReact: nav.isLive ? historyReact : undefined }}
            chat={{ gameId, userIdList, usernameList }}
            className="ag-game--traintime"
            guide={trainTimeGuide}
            intro={gameIntro}
        >
            <FcmTokenComp />

            {/* The claim sheet is a screen of its own (design 14b): its dark
                route header runs straight off the top bar, with the standings
                out of the way until the player comes back to the map. */}
            {!claimSheetRoute && scoreEntries.length > 0 && <GameScoreboard entries={scoreEntries} />}

            {gs && me && !claimSheetRoute && (
                <div className="ag-stat-row">
                    <Stat
                        value={<TicketBars tickets={myTickets} />}
                        label={`Tickets · ${ticketsDone}/${gs.myTickets.length} done`}
                        onClick={() => setShowTickets(v => !v)}
                        pressed={showTickets}
                    />
                    <Stat
                        value={<>{me.trains}<span className="ag-tt-stat-suffix">of {TRAINS_PER_PLAYER}</span></>}
                        label="Trains"
                    />
                    {/* The third tile is the Long Haul race (design 14a). The
                        deck and discard counts live on the face-up row, which
                        is on screen whenever it's a player's turn to draw. */}
                    <Stat
                        value={<>
                            {myRun}
                            <span className="ag-tt-stat-suffix">
                                {myRun > 0 && myRun === bestRun ? `you lead · +${LONG_HAUL_BONUS}` : `best ${bestRun}`}
                            </span>
                        </>}
                        label="Longest"
                    />
                </div>
            )}

            {complete && (
                <GameFinishBanner
                    message={abandoned ? abandoned.message : finishMessageOf(sharedWin, currentUserWon, playerName(displayedWinner))}
                    gameId={gameId}
                    gameUrl="traintime"
                    usernameList={usernameList}
                    userIdList={userIdList}
                    myUserId={myUserId}
                    turnTimer={gameData?.turnTimer}
                />
            )}

            {gs && claimSheetRoute && me ? (
                <TrainTimeClaimSheet
                    route={claimSheetRoute}
                    hand={gs.myHand}
                    me={me}
                    runAfterClaim={runAfterClaim}
                    onClaim={claimRoute}
                    onBack={() => setClaiming(false)}
                    pending={pendingTarget === 'claim'}
                />
            ) : gs && (
                <>
                    <TrainTimeScoreSheet rows={scoreRows} sharedWin={sharedWin} />

                    {(showTickets || scored) && (
                        <TrainTimeTicketPanel
                            groups={ticketGroups}
                            selectedTicketId={openTicketId}
                            onSelectTicket={id => setOpenTicketId(id === openTicketId ? null : id)}
                            scored={scored}
                        />
                    )}

                    <div className="ag-board-area">
                        <TrainTimeBoard
                            routeOwners={gs.routeOwners}
                            colourForOwner={(owner) => playerColourForId(owner, userIdList)}
                            nameForOwner={playerName}
                            claimableRoutes={claimableRoutes}
                            highlightClaimable={action === 'claim'}
                            selectedRouteId={selectedRouteId}
                            highlightedCities={highlightedCities}
                            onRouteClick={isMyTurn && !holdOpen && !submitting ? selectRoute : undefined}
                            boardTag={boardTag}
                        />
                        <div className="ag-tt-legend">
                            {scoreboardPlayers.map(({ userId, username, ps, colour, isMe }) => (
                                <span key={userId} className="ag-tt-legend-item">
                                    <span className="ag-tt-legend-rail" style={{ background: colour }} />
                                    {isMe ? 'You' : username} {ps.routesClaimed}
                                </span>
                            ))}
                            <span className="ag-tt-legend-item">
                                <span className="ag-tt-legend-rail" style={{ background: TRACK_PALETTE.grey.fill }} />
                                open {gs.routeOwners.filter(o => o === null).length}
                            </span>
                        </div>
                    </div>

                    {ticketChoice ? (
                        <TrainTimeTicketSheet
                            tickets={gs.myPendingTickets}
                            mustKeep={gs.myTicketsToKeep}
                            settingUp={settingUp}
                            chosen={keeping}
                            onToggle={toggleKeep}
                            onKeep={keepTickets}
                            pending={pendingTarget === 'keep-tickets'}
                        />
                    ) : nav.isLive && !complete && (
                        <ReadOnlyPanel readOnly={!isMyTurn}>{turnSheet}</ReadOnlyPanel>
                    )}

                    {recapAvailable && (
                        <TurnNavControls nav={nav as unknown as ReturnType<typeof useTurnNavigation>} canPlan={false} userIdList={userIdList} />
                    )}
                </>
            )}
        </GameShell>
    );
}
