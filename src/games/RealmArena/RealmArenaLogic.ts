import { ruleValuesOf, rulesetOf, type RealmArenaRuleset, type RulesContext } from "@/games/RealmArena/rulesets";
import { canReinforce, cleanRally, crowdedOut, isRallyAction, rallied, rallyHp, rallyRefusal, type RallyAction } from "@/games/RealmArena/rally";
import type { IGameData } from "@/utils/mongodb/GameData";
import type { uuidString } from "@/utils/apiModels/GameDataApi";
import { commandVersion, type ICommandOutcome, type IGameCommand, type IGameType } from "@/utils/apiModels/gameCommand";
import { serializable } from "@/utils/apiModels/Serialisable";
import { markDirty } from "@/utils/games/markDirty";
import { recordedRolls } from "@/utils/games/recordedRolls";
import { activeTurnOrder, isDropped, nextActivePlayer, registerPlayerDropoutAdapter } from "@/utils/games/playerDropout";
import { registerComputerTurnAdapter } from "@/utils/games/computerTurns";
import { v4 as uuidv4, NIL as NIL_UUID } from 'uuid';
import type { NextWave } from "@/games/RealmArena/apiModels";
import type { IRealmArenaCoop, IRealmArenaGameData, IRealmArenaSpecificGameState } from "@/games/RealmArena/RealmArenaModels";
import { DIFFICULTY_NAMES, UNKNOWN_ENEMY, enemyNameOf, factionById, loadoutPoolOf, musterBudget, readyMadeSquad, REALM_ONLY, warbandBudget, type Budget, type CharacterId, type FactionId, type OptionId } from "@/games/RealmArena/characters";
import { battlefieldById, battlefieldOf } from "@/games/RealmArena/maps";
import { addTally, NO_TALLY, type Tally } from "@/games/RealmArena/mastery";
import {
    areaDamage,
    abilitiesOf,
    actionPointsOf,
    act,
    allied,
    areaAround,
    armouredTeam,
    battleFrom,
    battleRounds,
    blastedIn,
    check,
    endTurn,
    ENEMY_SIDE,
    ENEMY_TURN_SEAT,
    fighterById,
    fogGhost,
    eliteArrivals, hatchSquares, holdOutDifficultyOf, holdOutStars, HOLD_OUT_STAR_INFO, HOLD_OUT_STARS, hordeSpawn, nestsProduce, SHRINE_OWNER, shrineOf, spawnThemeOf, spawnThreatOf,
    isBattleOver,
    isCombatant,
    isMinion,
    isStanding,
    isStructure,
    isWarband,
    landedSmoke,
    lastWaveRound,
    maxHpOf,
    musterRefusal,
    nextWaveRound,
    freeSquares,
    nextFighterId,
    newFighter,
    pickOf,
    readyMadeMuster,
    ROLL_SIDES,
    SCORED_FOR,
    squadSight,
    sideScore,
    sidesStanding,
    squadsStanding,
    structureBurning,
    standingPoints,
    standings,
    startTurn,
    stoutTeam,
    warbandSteps,
    TEAM_SIDE,
    viewOf,
    storedFighter,
    warbandOwner,
    warbandsFor,
    waveArrives,
    wavePurchase,
    wavesLanded,
    waveThemeOf,
    type Action,
    type BattleEvent,
    type BattleState,
    type Fighter,
    type MusterPick,
    type Roll,
} from "@/games/RealmArena/rules";
import { distance, facingTowards, squareAt, type Facing, type Square } from "@/utils/games/battlefield/terrain";
import { nextAction, turnMemo } from "@/games/RealmArena/ai";
import { swarmAction, swarmMemo } from "@/games/RealmArena/swarm";
import { playerHistory, tellEveryone, userToken, type IHistoryEntry } from "@/utils/games/history";
import { randomInt } from "@/utils/games/random";
import { endAsTeam } from "@/utils/games/endAsTeam";
import { capitalise, pluralize, possessive } from "@/utils/ui/text";

// ═══════════════════════════════════════════════════════════════════════════
//  REALM ARENA
// ═══════════════════════════════════════════════════════════════════════════
//
// docs/games/realm-arena.md §17.3 PR 3: the game type and §17.2's three
// commands. A turn is a run of `RealmArenaAct`s — one action each, so a player
// sees a shot land before choosing the next — and one `RealmArenaEndTurn`. The
// muster before the battle is one `RealmArenaMuster` a player.
//
// Nothing here decides a rule. Every action is checked and resolved by
// rules.ts, which never draws a random number: `RealmArenaAct` draws the rolls
// it's asked for, records them in order, and on a replay hands the recorded
// ones back instead (§17.2).
//
// In co-op (§29) the computer's warbands take their turns after the players',
// through the same two steps a player's action and End turn go through
// (`applyAction`, `applyEndTurn`), and what they did is recorded, so a replay
// never asks the planner again (§29.7). Since command version 13 each warband's
// turn is a command of its own (`RealmArenaWarbandTurn`), which the server
// plays once the player's End turn is saved (realm-arena-hold-out.md §3);
// before it, the End turn held them.

const INVALID: ICommandOutcome = { validMove: false, turnOver: false };

/**
 * The battle as rules.ts reads it: the map, with what has been blasted cleared
 * from it (§22), in fog of war if it's fought in it and not yet over — the fog
 * lifts once the battle is (`complete`, §27).
 */
export function battleOf(gs: IRealmArenaSpecificGameState, complete = false): BattleState {
    return battleFrom(battlefieldOf(gs.map, gs.blasted ?? [], gs), {
        fighters: (gs.fighters ?? []).map(storedFighter),
        fog: gs.fog === true && !complete,
        seats: gs.seats,
        coop: gs.coop !== undefined,
        rulesVersion: gs.rulesVersion,
        armoured: armouredTeam(gs.coop?.mission, gs.rulesVersion, gs.coop?.enemy),
    });
}

/** Each player's points to muster with (§13.6): the party's, moved by the battle's size (§30.5). */
export function budgetOf(gs: IRealmArenaSpecificGameState): Budget {
    return musterBudget(gs.seats.length, gs.coop !== undefined, gs.size);
}

/** The factions each player may muster from (B6): the host's choice, or the Realm alone in a battle from before it. */
export function playableFactions(gs: IRealmArenaSpecificGameState): readonly FactionId[] {
    return gs.factions ?? REALM_ONLY;
}

/** How many rounds this battle lasts (`battleRounds`): the one length its ending, its waves, its round counter and its record all read. */
export function battleRoundsOf(gs: Pick<IRealmArenaSpecificGameState, "seats" | "coop" | "rulesVersion">): number {
    return battleRounds(gs.seats.length, { mission: gs.coop?.mission, rulesVersion: gs.rulesVersion });
}

/** Each co-op warband's points (§30.5): the players', moved by the difficulty, and in a stout Hold Out (`stoutTeam`) a rung further down. */
export function warbandBudgetOf(gs: IRealmArenaSpecificGameState): Budget {
    return warbandBudget(gs.seats.length, gs.size, gs.coop?.difficulty, warbandSteps(gs.coop?.mission, gs.rulesVersion));
}

/**
 * The squad every warband musters, and each wave refills it to (§29.7, §30.3):
 * its faction's ready-made squad for its budget — or, for a horde
 * (realm-arena-hold-out.md §4.2, §5.1), its starting horde, `STARTING_HORDE`
 * threat bought on its first theme.
 */
function warbandSquad(gs: IRealmArenaSpecificGameState): readonly CharacterId[] {
    const faction = factionById(gs.coop?.enemy, gs);
    if (!faction.horde) return readyMadeSquad(faction, warbandBudgetOf(gs));
    const theme = spawnThemeOf(faction, 1, gs);
    return theme ? hordeSpawn(theme, ruleValuesOf(gs).STARTING_HORDE ?? 0, { minions: 0, others: 0 }, gs).bought : [];
}

/** What a warband of a horde stands now (realm-arena-hold-out.md §4.4): its minions and its others standing, hatchlings counted. */
function hordeCountOf(gs: IRealmArenaSpecificGameState, owner: string): { minions: number; others: number } {
    const standing = gs.fighters.filter(fighter => fighter.owner === owner && isCombatant(fighter, gs));
    const minions = standing.filter(fighter => isMinion(fighter, gs)).length;
    return { minions, others: standing.length - minions };
}

/**
 * Whether it's `userId`'s turn in this game, in this phase. `currentTurn` is
 * the route's check too; this is the command's own, so a command that reaches
 * a game some other way (a replay, the turn-timeout sweep) is held to it.
 */
function onTurn(data: IRealmArenaGameData, userId: string, phase: IRealmArenaSpecificGameState["phase"]): boolean {
    return !data.complete && data.specificGameState.phase === phase && data.currentTurn === userId
        && data.gameState.turnOrder.includes(userId);
}

/**
 * Whose turn follows `userId`'s (§5.1): the next seat round the table, stepping
 * over anyone dropped and, once the battle has begun, any squad with nobody
 * left standing — a wiped-out squad takes no more turns, and its score stands.
 * `userId` itself may be either. `userId` back when nobody else can play,
 * which only a battle that is already over can come to.
 */
export function nextSeat(data: IRealmArenaGameData, userId: string): string {
    const gs = data.specificGameState;
    const battle = gs.phase === "battle" ? battleOf(gs) : undefined;
    const plays = (seat: string) => !battle || takesTurn(gs, battle, seat);
    // A seat still owing its rally choice (§39.4) hasn't had a turn in the round a wave has just begun: the
    // turn that ended was the last of the one before, so the next is the first at the table to play.
    const order = data.gameState.turnOrder;
    const from = owesRally(gs, userId) ? order[order.length - 1] : userId;
    let next = nextActivePlayer(data, from);
    while (next !== from && !plays(next)) next = nextActivePlayer(data, next);
    return next;
}

/** Whether `userId` owes a rally choice (§39.4). */
export const owesRally = (gs: Pick<IRealmArenaSpecificGameState, "rallyOwed">, userId: string): boolean => gs.rallyOwed?.includes(userId) === true;

/**
 * `userId` owes no rally choice any more: it was made, or they left (§39.4).
 * The last one clears the list by assigning `undefined`, never `delete`: on a
 * Mongoose document `delete` leaves the path cached, and the save still writes
 * the old list.
 */
export function forgiveRally(gs: Pick<IRealmArenaSpecificGameState, "rallyOwed">, userId: string): void {
    const left = (gs.rallyOwed ?? []).filter(seat => seat !== userId);
    gs.rallyOwed = left.length > 0 ? left : undefined;
}

/**
 * Whether a seat has a turn to take once the battle has begun: it has someone
 * standing, or it owes a rally choice and a Reinforce is on offer — the
 * wiped-out player it can bring back, if there is room (§39.4). The one test
 * `nextSeat` and `handOff` step past a seat by.
 */
function takesTurn(gs: IRealmArenaSpecificGameState, battle: BattleState, userId: string): boolean {
    return squadsStanding(battle, [userId]).length > 0 || (owesRally(gs, userId) && canReinforce(battle, gs.seats, userId));
}

/**
 * Adds what a run of events scored to the scores (§13.7), and counts every
 * nest (§39.7) destroyed against the warband they stand for, which its next
 * wave's budget reads (`waveBudgetOf`) — whoever downed it: the team, or the
 * Swarm itself by a burst, bile or burn, or a burn whose setter is gone, a
 * forced error of the AI team. Only the team's own downings score (the `scored`
 * events, untouched here). The ones whose fall the team was told of
 * (`nestsSeenDestroyed`) are counted apart, the only count a fogged response
 * may send: a nest falling out of its sight never reaches it. Each is replaced
 * rather than changed in place.
 */
function addScores(gs: IRealmArenaSpecificGameState, events: readonly BattleEvent[]): void {
    const scores = { ...gs.scores };
    let nests = gs.nestsDestroyed;
    let seenFall = gs.nestsSeenDestroyed ?? 0;
    for (const event of events) {
        if (event.kind === "scored") scores[event.player] = (scores[event.player] ?? 0) + event.points;
        if (event.kind !== "downed") continue;
        const nest = gs.fighters.find(fighter => fighter.id === event.fighter);
        if (!nest || !isStructure(nest, gs)) continue;
        nests = { ...nests, [nest.owner]: (nests?.[nest.owner] ?? 0) + 1 };
        // The team shares its sight, so any seat's view is its own.
        if (!gs.fog || toldTo([event], battleOf(gs), gs.seats[0]).length > 0) seenFall++;
    }
    gs.scores = scores;
    if (nests !== gs.nestsDestroyed) gs.nestsDestroyed = nests;
    // Every nest down at once with a wave still to land (§39.9): kept for good, though they regrow.
    if (nests !== undefined && !gs.nestsCleared && gs.coop?.mission === "holdOut" && nextWaveRound(gs.roundsPlayed + 1, battleRoundsOf(gs)) !== undefined) {
        const structures = gs.fighters.filter(fighter => isStructure(fighter, gs));
        if (structures.length > 0 && !structures.some(isStanding)) gs.nestsCleared = true;
    }
    if (seenFall !== (gs.nestsSeenDestroyed ?? 0)) gs.nestsSeenDestroyed = seenFall;
}

// ─── Mastery (§23.3) ─────────────────────────────────────────────────────────

/**
 * Which count an action adds one to for the character taking it (§23.1): an
 * attack or an aimed shot, an ability, or an item. A cleave is one ability
 * however many it strikes, and so is every ability an option swaps in, a
 * crippling shot among them (§23.2). A move — a sneak too — hunkering down
 * and going on watch earn nothing, since every character can do them.
 */
const TALLIED: Readonly<Partial<Record<Action["kind"], keyof Tally>>> = {
    attack: "attacks",
    aimedShot: "attacks",
    cleave: "abilities",
    leap: "abilities",
    slashAndDash: "abilities",
    bulwark: "abilities",
    taunt: "abilities",
    shove: "abilities",
    poisonArrow: "abilities",
    bouncingArrow: "abilities",
    splittingArrow: "abilities",
    shootDodge: "abilities",
    iceBall: "abilities",
    bile: "abilities",
    hatch: "abilities",
    carapace: "abilities",
    thunder: "abilities",
    focus: "abilities",
    beckon: "abilities",
    blessing: "abilities",
    ward: "abilities",
    runeRaise: "abilities",
    shieldWall: "abilities",
    fireball: "abilities",
    dynamite: "abilities",
    heal: "abilities",
    raise: "abilities",
    shieldBash: "abilities",
    demolish: "abilities",
    cripplingShot: "abilities",
    huntersMark: "abilities",
    purify: "abilities",
    rend: "abilities",
    regrowth: "abilities",
    burst: "abilities",
    throw: "items",
    draught: "items",
};

/**
 * The fighters with what an action earned added to their tallies: one to the
 * actor's count for the action (`TALLIED`), whatever it rolled, and an attack
 * for every watcher whose reaction it set off — on overwatch or on guard,
 * during somebody else's command. Run on every action, so undo takes a tally
 * back with the snapshot it restores.
 */
export function tallied(fighters: readonly Fighter[], action: Action, events: readonly BattleEvent[]): Fighter[] {
    const own = TALLIED[action.kind];
    const credits: [number, keyof Tally][] = [
        ...(own ? [[action.fighter, own] as [number, keyof Tally]] : []),
        ...events.flatMap((event): [number, keyof Tally][] =>
            (event.kind === "shot" || event.kind === "struck") && event.reaction ? [[event.fighter, "attacks"]] : []),
    ];
    return fighters.map(fighter => credits.reduce((one, [id, count]) => id !== fighter.id ? one
        : { ...one, tally: addTally(one.tally ?? NO_TALLY, { ...NO_TALLY, [count]: 1 }) }, fighter));
}

// ─── Undo (docs/undo.md) ────────────────────────────────────────────────────
//
// The eighth game to take a move back, and shaped like Fires Out's: a turn is
// a run of `RealmArenaAct`s and only End turn hands it on, and the player
// sends it. So there is no ten-second hold (§5) — Undo is simply there until
// the player does something that isn't undoable.
//
// Undoable: a move, a sneak, hunkering down, going on watch, a shield wall, a
// heal or a Regrowth, a raise, a Purify, a Hunter's mark, a healing draught,
// and a throw or a Demolish that lands on nobody — a smoke pot always does
// (§21.2) — the actions that roll nothing and hurt nobody. A fire flask or a Demolish that
// lands on nobody still blasts low cover away (§22), and is still taken back
// whole: the snapshot holds what was blasted. A mark hurts nobody either: it
// only makes a target easier to hit, which the other side sees whether or not
// it's taken back.
// Never an attack of any kind (an attack, an aimed shot, a crippling shot, a
// cleave, a shield bash, a fireball, a flask or a Demolish that lands on
// someone): a shot rolls, and a strike, a fireball or a flask hits someone
// the other side has seen it land on. Nor a move that sets
// anyone off: an overwatch shot rolls, and a guard's strike is an attack on
// the mover, so a move a watcher reacted to stays made. That is decided off
// what the action did rather than off its kind — `peaceful` — so a move along
// a path nobody watches can be taken back, and the same move into a watcher's
// sight can't. Taking back an item's use puts the item back: the snapshot
// holds it like everything else.
//
// Anything that isn't peaceful empties the stack rather than only moving the
// anchor: otherwise a peaceful action after it would push on top of the older
// snapshots, and undoing that one would put the anchor back in reach of a
// state from before the attack. The stack is emptied on every hand-off in
// CheckEndTurn too, which the turn timer's End turn goes through, so no
// snapshot outlives its turn.

/** The kinds that can ever be taken back: no attack is among them. */
const UNDOABLE_KINDS: ReadonlySet<Action["kind"]> = new Set(["move", "sneak", "hunker", "watch", "shieldWall", "heal", "regrowth", "raise", "purify", "huntersMark", "draught", "throw", "demolish", "slashAndDash", "taunt", "focus", "blessing", "ward", "beckon", "leap", "runeRaise"]);

/**
 * What an undoable action may have done: everything but an attack landing, a
 * knock-out or the points for one. A heal, a draught or a Purify clearing an
 * effect is an `effect` event, and so is a mark (§20.3). Cover blasted away
 * hurts nobody (§22). A `thrown` or a `demolished` event is peaceful only when
 * it hit nobody, which `peaceful` checks itself.
 */
const PEACEFUL_EVENTS: ReadonlySet<BattleEvent["kind"]> = new Set(["moved", "healed", "raised", "hunkered", "shieldWall", "watching", "effect", "marked", "blasted", "ability"]);

const UNDO_DEPTHS = new WeakMap<object, number>();

/**
 * How many snapshots the stack keeps, under the battle's own catalogue: a
 * character's whole turn of one-AP moves, for the character with the most AP
 * it could have — its turn's (`actionPointsOf`, every bonus included) and what
 * its abilities add when used (`Ability.bonusAp`), with any option it could be
 * mustered with. A character with a pool (§40) counts every ability it could pick,
 * so a bonus a default loadout leaves out is still reached. A turn spread over the squad can hold more undoable actions
 * than that, which only costs reach — the anchor decides what can be restored.
 */
export function undoDepthOf(context: RulesContext): number {
    const catalogue = rulesetOf(context);
    let depth = UNDO_DEPTHS.get(catalogue);
    if (depth === undefined) {
        const { CHARACTERS, OPTIONS, ABILITIES } = catalogue;
        const options = Object.keys(OPTIONS) as OptionId[];
        const kits = (Object.keys(CHARACTERS) as CharacterId[]).flatMap(character =>
            [undefined, ...options.filter(id => OPTIONS[id]?.character === character)].map(option => ({ character, option, loadout: loadoutPoolOf(character, context)?.entries.map(entry => entry.ability) })));
        const onUse = (fighter: (typeof kits)[number]) => abilitiesOf(fighter, context).reduce((sum, id) => sum + (ABILITIES[id]?.passive ? 0 : ABILITIES[id]?.bonusAp ?? 0), 0);
        depth = Math.max(...kits.map(fighter => actionPointsOf(fighter, context) + onUse(fighter)));
        UNDO_DEPTHS.set(catalogue, depth);
    }
    return depth;
}

/** Whether an action rolled nothing and hurt nobody, so taking it back hands nobody a second go at a roll. A throw or a Demolish is, when it landed on nobody. */
function peaceful(action: Action, events: readonly BattleEvent[], rolls: readonly number[]): boolean {
    return UNDOABLE_KINDS.has(action.kind) && rolls.length === 0
        && events.every(event => PEACEFUL_EVENTS.has(event.kind) || ((event.kind === "thrown" || event.kind === "demolished") && event.targets.length === 0));
}

/**
 * Whether an action showed its player an enemy their side couldn't see
 * before it, or someone else's smoke cloud (§27): a move round a corner, cover
 * blasted open, an ally raised.
 * What's been seen can't be unseen, so such an action can't be taken back —
 * or a player could step out, look, and step back for free. Never in a battle
 * without fog, where everyone is seen already.
 */
function revealed(before: BattleState, after: BattleState, player: string): boolean {
    if (!after.fog) return false;
    const sighted = (state: BattleState) => {
        const view = viewOf(state, player);
        const others = view.fighters.filter(fighter => !allied(view, fighter.owner, player));
        return { ids: others.map(fighter => fighter.id), clouds: [...landedSmoke(others), ...view.clouds ?? []] };
    };
    const was = sighted(before), now = sighted(after);
    return now.ids.some(id => !was.ids.includes(id)) || now.clouds.some(cloud => !was.clouds.includes(cloud));
}

/**
 * What an action changes of the battle, and what a viewer's board is drawn
 * from (`gameStateToModel`): the characters, the cover blasted away, where each
 * side last saw the other's, the co-op state a sighting writes to, and the
 * score.
 */
export type RealmArenaBoard = Pick<IRealmArenaSpecificGameState, "fighters" | "blasted" | "sightings" | "coop" | "scores">;

/**
 * The board as plain objects, copied so nothing that happens next reaches it:
 * what the undo stack keeps, and what a warband's turn keeps after each part
 * of it (`EnemyTurn`). The stored fighters may be a Mongoose copy, which
 * `storedFighter` reads back in full.
 */
export function boardOf(gs: RealmArenaBoard): RealmArenaBoard {
    return {
        fighters: (gs.fighters ?? []).map(storedFighter),
        ...(gs.sightings ? { sightings: Object.fromEntries(Object.entries(gs.sightings).map(([viewer, ghosts]) => [viewer, ghosts.map(ghost => ({ ...ghost }))])) } : {}),
        ...(gs.coop ? { coop: { ...gs.coop } } : {}),
        blasted: [...(gs.blasted ?? [])],
        scores: { ...gs.scores },
    };
}

/**
 * The whole state, as plain objects the undo stack can keep and hand back.
 * Never nests a stack: a snapshot's own `undoStack` is empty, and restoring
 * one leaves the live stack where it is anyway.
 */
export function cloneRealmArenaState(gs: IRealmArenaSpecificGameState): IRealmArenaSpecificGameState {
    return {
        map: gs.map,
        seats: [...gs.seats],
        phase: gs.phase,
        roundsPlayed: gs.roundsPlayed,
        ...boardOf(gs),
        ...(gs.fog ? { fog: true } : {}),
        ...(gs.size ? { size: gs.size } : {}),
        ...(gs.factions ? { factions: [...gs.factions] } : {}),
        ...(gs.rulesVersion !== undefined ? { rulesVersion: gs.rulesVersion } : {}),
        ...(gs.rallyOwed ? { rallyOwed: [...gs.rallyOwed] } : {}),
        ...(gs.nestsDestroyed ? { nestsDestroyed: { ...gs.nestsDestroyed } } : {}),
        ...(gs.nestsSeenDestroyed ? { nestsSeenDestroyed: gs.nestsSeenDestroyed } : {}),
        ...(gs.nestsCleared ? { nestsCleared: true as const } : {}),
        musters: (gs.musters ?? []).map(({ owner, faction, picks }) => ({ owner, ...(faction ? { faction } : {}), picks: picks.map(pickOf) })),
        // Written once as the battle is created and never changed, so shared.
        mastery: gs.mastery ?? {},
        undoStack: [],
        undoAnchorId: null,
    };
}

/**
 * Pushes a snapshot taken before `command`'s first mutation and moves the
 * anchor onto `command`. Capped at `undoDepthOf` — dropping the oldest only
 * ever costs reach, never correctness.
 */
function commitUndo(gs: IRealmArenaSpecificGameState, command: IGameCommand, before: IRealmArenaSpecificGameState): void {
    gs.undoStack = [...(gs.undoStack ?? []), { by: command.senderId, state: before }].slice(-undoDepthOf(gs));
    gs.undoAnchorId = command.id;
}

/** Forgets every snapshot: after anything that isn't peaceful, and on every hand-off. */
function clearUndo(gs: IRealmArenaSpecificGameState): void {
    gs.undoStack = [];
    gs.undoAnchorId = null;
}

// ─── Narration ──────────────────────────────────────────────────────────────
//
// The history line an action writes, continuing the sentence its player's
// name starts: "Alice moved their Knight; Bob's Archer fired on overwatch: a
// hit for 3". Characters are named by owner and kind — every squad is public
// once the battle has begun.
//
// In co-op the warbands are named by their faction (§29.6): "the Renegades'
// Archer fired on overwatch". A random enemy isn't, until the team has seen
// it (§29.3): a character's kind is its faction, so until then the log calls
// the enemy "the enemy" and each of its characters "an enemy character". A
// line is kept as it was written, so those lines stay as the team knew them.

/**
 * Whether the team knows whom it fights (§29.3): a faction the host picked,
 * from the start, or a random one once it has been seen. Never in a
 * free-for-all, which has no enemy.
 */
export function enemyKnown(coop: IRealmArenaCoop | undefined): boolean {
    return coop !== undefined && !enemyHidden(coop);
}

/** Whether whom the team fights is still hidden from it: a random enemy not yet seen (§29.3). */
export function enemyHidden(coop: IRealmArenaCoop | undefined): boolean {
    return coop?.random === true && coop.enemySeen !== true;
}

/**
 * Events as a hidden enemy's characters may be told (§29.3), on the wire and
 * in the recap: anything one of them (`hidden`) did that says which kind of
 * character did it — a sneak, a shield wall, a mark, a heal or a raise — and
 * so which faction, isn't told, and a sneak is told as a move. A shot, a
 * strike or a blast says only what it did to whom. A healing draught is an
 * item, which any faction can carry.
 */
export function unnamed(events: readonly BattleEvent[], hidden: (fighter: number) => boolean): BattleEvent[] {
    return events.flatMap((event): BattleEvent[] => {
        // Only an enemy shoves one of the team: the push would name its kit.
        if (event.kind === "moved" && event.via === "shove" && !hidden(event.fighter)) return [withoutVia(event)];
        if (!("fighter" in event) || !hidden(event.fighter)) return [event];
        switch (event.kind) {
            case "moved": return [{ ...withoutVia(event), sneaking: false }];
            case "shot": return [withoutVia(event)];
            case "struck": return [withoutVia(event)];
            case "ability": return [];
            // Which kind stood the hatchling up would name the Queen; it is seen where it stands, as any character is.
            case "hatched": return [];
            case "iceBall":
            case "bile":
            case "fireball":
            case "dynamite":
            case "demolished":
            case "burst": return event.targets.map(target => ({ kind: "struck", fighter: event.fighter, target, damage: areaDamage(event, target), reaction: false }));
            case "shieldWall":
            case "marked":
            case "raised": return [];
            case "healed": return event.via === "draught" ? [event] : [];
            default: return [event];
        }
    });
}

/** An event without the ability it names (`via`). */
function withoutVia<Event extends { via?: unknown }>(event: Event): Omit<Event, "via"> {
    const { via: _via, ...rest } = event;
    return rest;
}

/**
 * How the log names an owner (§29.6): a player by their history token, which
 * the shared resolver turns into their name; a warband by its faction's
 * `enemyName`, as plain text — "the Renegades" — or, while a random enemy is
 * hidden, "the enemy" (§29.3). The resolver would show a warband's token as
 * an unknown player.
 */
export function ownerToken(owner: string, coop: IRealmArenaCoop | undefined, context?: RulesContext): string {
    if (owner === SHRINE_OWNER) return "the team";
    if (!isWarband(owner)) return userToken(owner);
    return enemyNameOf(coop && enemyKnown(coop) ? coop.enemy : undefined, context);
}

/**
 * How the log names a character: "their Knight", "Bob's Archer" — or, in a
 * line written for a player whose side didn't see it (`seen`, §27.2), "a
 * character out of sight", as the board names one.
 */
function whose(fighters: readonly Fighter[], id: number, actor: string, coop: IRealmArenaCoop | undefined, seen?: (id: number) => boolean, context?: RulesContext): string {
    if (seen && !seen(id)) return "a character out of sight";
    const fighter = fighters.find(one => one.id === id);
    if (!fighter) return "a character";
    const own = fighter.owner === actor;
    // The team's Shrine (realm-arena-hold-out.md §5.2) is nobody's own.
    if (fighter.owner === SHRINE_OWNER) return "the Shrine";
    if (isWarband(fighter.owner) && !enemyKnown(coop)) return own ? "one of its characters" : "an enemy character";
    const name = rulesetOf(context).CHARACTERS[fighter.character].name;
    return own ? `their ${name}` : `${possessive(ownerToken(fighter.owner, coop, context))} ${name}`;
}

/** What `clause` tells each event with: who is who to the line's reader, and the battle's catalogue. */
interface ClauseContext {
    /** A character, as the line names it (`whose`). */
    name: (id: number) => string;
    /** Whom a blast hit, of the characters the line's reader saw (§27.2). */
    hitIn: (targets: readonly number[]) => readonly number[];
    actor: string;
    coop: IRealmArenaCoop | undefined;
    context: RulesContext | undefined;
    rules: RealmArenaRuleset;
    /** Whether the enemy is still hidden (§29.3): its effects are told without their names. */
    hidden: boolean;
}

/** ", hitting 2 characters for 3", or nothing when it hit nobody the reader saw; `each` false leaves the damage out, for a blast that did each its own. */
function hitting({ hitIn }: ClauseContext, event: { targets: readonly number[]; damage: number }, each: boolean): string {
    const hit = hitIn(event.targets).length;
    return hit === 0 ? "" : `, hitting ${pluralize(hit, "character")}${each ? ` for ${event.damage}` : ""}`;
}

/** "a hit for 3", "a graze for 1", "a miss". */
const landed = (damage: number, graze: boolean) => damage === 0 ? "a miss" : `${graze ? "a graze" : "a hit"} for ${damage}`;

function shotClause({ name, rules }: ClauseContext, event: Extract<BattleEvent, { kind: "shot" }>): string {
    const result = landed(event.damage, event.result === "graze");
    if (event.reaction) return `${name(event.fighter)} fired on overwatch: ${result}`;
    const how = event.via ? `fired ${rules.ABILITIES[event.via]!.name} at` : "shot";
    return `${how} ${name(event.target)} with ${name(event.fighter)} (${event.chance}%): ${result}`;
}

function struckClause({ name, rules }: ClauseContext, event: Extract<BattleEvent, { kind: "struck" }>): string {
    // A Leap's landing, a Shove's collision or a bounce: no strike, and no roll.
    if (event.via) return `hit ${name(event.target)} with ${name(event.fighter)}'s ${rules.ABILITIES[event.via]!.name} for ${event.damage}`;
    // A strike that rolled and missed did no damage: "and missed", as a shot's "a miss".
    const outcome = event.missed ? "and missed" : `for ${event.damage}`;
    return event.reaction
        ? `${name(event.fighter)} struck on guard ${outcome}`
        : `struck ${name(event.target)} with ${name(event.fighter)} ${outcome}`;
}

function healedClause({ name }: ClauseContext, event: Extract<BattleEvent, { kind: "healed" }>): string {
    const hp = event.hp > 0 ? ` for ${event.hp}` : "";
    const self = event.target === event.fighter;
    if (event.via === "draught") return `healed ${name(event.target)} with ${self ? "its" : `${name(event.fighter)}'s`} healing draught${hp}`;
    // A Purify, a Heal or a Regrowth on the healer itself needs no "with" to say so.
    return `${event.via === "purify" ? "purified" : "healed"} ${name(event.target)}${self ? "" : ` with ${name(event.fighter)}`}${hp}`;
}

function movedClause({ name, rules }: ClauseContext, event: Extract<BattleEvent, { kind: "moved" }>): string {
    const how = event.via ? `moved with ${rules.ABILITIES[event.via]!.name}` : event.sneaking ? "sneaked" : "moved";
    return `${how} ${name(event.fighter)}`;
}

function areaClause(c: ClauseContext, event: Extract<BattleEvent, { kind: "fireball" | "iceBall" | "bile" | "dynamite" }>): string {
    const hit = pluralize(c.hitIn(event.targets).length, "character");
    return `${ACTION_PHRASES[event.kind]} with ${c.name(event.fighter)}, hitting ${hit}${event.damages ? "" : ` for ${event.damage}`}`;
}

function burnedClause({ name, rules, hidden }: ClauseContext, event: Extract<BattleEvent, { kind: "burned" }>): string {
    if (!event.effect) return `${name(event.fighter)} burned for ${event.damage}`;
    return `${name(event.fighter)} took ${event.damage} damage from ${hidden ? "an effect" : rules.EFFECTS[event.effect]!.name}`;
}

/** How each kind of event is told in a history line. */
const CLAUSES: { [K in BattleEvent["kind"]]: (c: ClauseContext, event: BattleEvent & { kind: K }) => string } = {
    ability: ({ name, rules }, event) => `used ${rules.ABILITIES[event.ability]!.name} with ${name(event.fighter)}${event.fizzled ? `, but there was no room to stand it` : ""}`,
    hatched: ({ name }, event) => `${ACTION_PHRASES.hatch} with ${name(event.fighter)}`,
    moved: movedClause,
    shot: shotClause,
    struck: struckClause,
    fireball: areaClause,
    iceBall: areaClause,
    bile: areaClause,
    dynamite: areaClause,
    downed: ({ name }, event) => `${name(event.fighter)} is down`,
    healed: healedClause,
    thrown: (c, event) => `threw a ${c.rules.ITEMS[event.item].name.toLowerCase()} with ${c.name(event.fighter)}${hitting(c, event, event.damage > 0)}`,
    blasted: (_, event) => `blasted away ${pluralize(event.squares.length, "square")} of low cover`,
    demolished: (c, event) => `used ${c.rules.ABILITIES.demolish.name} with ${c.name(event.fighter)}${hitting(c, event, !event.damages)}`,
    marked: ({ name, rules }, event) => `used ${rules.ABILITIES.huntersMark.name} with ${name(event.fighter)}`,
    burst: (c, event) => `burst ${c.name(event.fighter)}${event.downed ? " as it fell" : ""}${hitting(c, event, !event.damages)}`,
    raised: ({ name }, event) => `raised ${name(event.target)} with ${name(event.fighter)}`,
    hunkered: ({ name }, event) => `hunkered ${name(event.fighter)} down`,
    shieldWall: ({ name }, event) => `raised a shield wall with ${name(event.fighter)}`,
    watching: ({ name }, event) => `put ${name(event.fighter)} on watch`,
    spotted: ({ name }, event) => `${name(event.fighter)} found ${name(event.by)} in its way, and went round`,
    effect: ({ name, rules }, event) => `${name(event.fighter)} is ${event.change === "cleared" ? "no longer " : ""}${rules.EFFECTS[event.effect]!.state}`,
    burned: burnedClause,
    scored({ actor, coop, context }, event) {
        const who = event.player === actor ? "scored" : `${ownerToken(event.player, coop, context)} scored`;
        return `${who} ${event.points} for ${SCORED_FOR[event.reason]}`;
    },
};

/**
 * What one event says. The acting player's own deeds start with a verb, so
 * they read straight on from the name; anyone else's start with who did it.
 */
function clause(event: BattleEvent, fighters: readonly Fighter[], actor: string, coop: IRealmArenaCoop | undefined, seen?: (id: number) => boolean, context?: RulesContext): string {
    const name = (id: number) => whose(fighters, id, actor, coop, seen, context);
    const hitIn = (targets: readonly number[]) => seen ? targets.filter(seen) : targets;
    const hidden = enemyHidden(coop);
    const warbands = (id: number) => isWarband(fighters.find(one => one.id === id)?.owner ?? "");
    // An effect a hidden enemy left names the weapon it came from — Corroded
    // the Swarm's acid, Burning the Mage's fire — on its turn, or on a
    // teammate it hit on overwatch (§31.3).
    if (hidden && event.kind === "effect" && event.change !== "cleared" && (isWarband(actor) || !warbands(event.fighter))) return `${name(event.fighter)} is afflicted`;
    const veiled = hidden && "fighter" in event && warbands(event.fighter) ? veiledClause(event, name, hitIn) : undefined;
    if (veiled !== undefined) return veiled;
    const told: ClauseContext = { name, hitIn, actor, coop, context, rules: rulesetOf(context), hidden };
    return (CLAUSES[event.kind] as (c: ClauseContext, event: BattleEvent) => string)(told, event);
}

/**
 * What a hidden enemy's character did (§29.3), where the deed would name its
 * kind: that it moved, or used an ability, never which — an ability is a kind
 * of character's, and a character's kind is its faction. Undefined for
 * anything that says nothing of the kind, told as `clause` tells it.
 */
function veiledClause(event: BattleEvent, name: (id: number) => string, hitIn: (targets: readonly number[]) => readonly number[]): string | undefined {
    const hit = (targets: readonly number[], damage: number) => hitIn(targets).length === 0 ? "" : `, hitting ${pluralize(hitIn(targets).length, "character")} for ${damage}`;
    switch (event.kind) {
        case "moved": return `moved ${name(event.fighter)}`;
        case "fireball":
        case "iceBall":
        case "bile":
        case "dynamite":
        case "demolished":
        case "burst":
            // A Bloater's death burst names no ability: it was downed, and the blast is what it did as it fell (§39.3).
            if (event.kind === "burst" && event.downed) return `released a blast as ${name(event.fighter)} fell${hit(event.targets, event.damage)}`;
            return `used an ability with ${name(event.fighter)}${hit(event.targets, event.damage)}`;
        case "healed": return event.via === "draught" ? undefined : `used an ability on ${name(event.target)} with ${name(event.fighter)}`;
        case "raised": return `used an ability on ${name(event.target)} with ${name(event.fighter)}`;
        case "hatched":
        case "ability":
        case "marked":
        case "shieldWall": return `used an ability with ${name(event.fighter)}`;
        default: return undefined;
    }
}

/** A move told once, however many times reactions broke it up. */
function narrate(events: readonly BattleEvent[], before: readonly Fighter[], actor: string, coop: IRealmArenaCoop | undefined, seen?: (id: number) => boolean, context?: RulesContext): string {
    return events
        .filter((event, index) => event.kind !== "moved" || events.findIndex(one => one.kind === "moved") === index)
        .map(event => clause(event, before, actor, coop, seen, context))
        .join("; ");
}

/**
 * The history line an owner's deed writes, named by `ownerToken`. A warband's
 * carries no `actorId`: nobody can react to the computer, or be pushed about
 * a reaction from it.
 */
function lineBy(owner: string, text: string, coop: IRealmArenaCoop | undefined, context?: RulesContext): IHistoryEntry {
    return isWarband(owner) ? { text: capitalise(`${ownerToken(owner, coop, context)} ${text}`) } : playerHistory(owner, text);
}

/**
 * What each player was told of a run of events in a battle fought in fog of
 * war (§27.2), by userId: the events their line of the log was written from
 * (`toldTo`) — none for a player who wasn't told the line at all.
 */
export type Told = Record<string, BattleEvent[]>;

/**
 * What each player was told of some events (`toldTo`), read from `battle` —
 * the battle as they left it, which is the current one unless the caller has
 * it already. Only in a battle fought in fog of war (§27); undefined without.
 */
function toldByViewer(data: IRealmArenaGameData, events: readonly BattleEvent[], battle = battleOf(data.specificGameState)): Told | undefined {
    if (!battle.fog) return undefined;
    return Object.fromEntries(data.gameState.turnOrder.map(viewer => [viewer, toldTo(events, battle, viewer)]));
}

/**
 * Writes the line `write` makes of some events to the log — and, in a battle
 * fought in fog of war, the line as each player's side saw them (§27.2):
 * written from only the events they were told (`toldTo`), naming every
 * character they didn't see as one out of sight (`seen`). `write` gives
 * nothing for a player it has nothing to say to, who isn't told the line at
 * all, and nothing at all for no events. Read from the battle as the events
 * left it, as a review reads it. Returns what each player was told, in fog.
 */
function writeLine(
    data: IRealmArenaGameData,
    events: readonly BattleEvent[],
    write: (events: readonly BattleEvent[], seen?: (id: number) => boolean) => IHistoryEntry | undefined,
): Told | undefined {
    const line = write(events);
    if (!line) return undefined;
    const battle = battleOf(data.specificGameState);
    data.gameState.history.unshift(line);
    const told = toldByViewer(data, events, battle);
    if (!told) return undefined;
    line.perViewer = data.gameState.turnOrder.flatMap(viewer => {
        const own = write(told[viewer], witnessed(events, battle, viewer));
        return own ? [{ userId: viewer, text: own.text }] : [];
    });
    return told;
}

/**
 * Notes a random enemy seen (§29.3) once any of its characters is in the
 * team's view: the team shares its sight (§29.1), so any seat's view is the
 * team's. Without fog that's the moment the squads take the field. Run after
 * everything that can change what the team sees, so the line written by the
 * command that showed it is the last to keep the enemy unnamed.
 */
function noteSighting(gs: IRealmArenaSpecificGameState, events: readonly BattleEvent[] = []): void {
    rememberFogSightings(gs, events);
    const coop = gs.coop;
    if (!enemyHidden(coop) || gs.phase !== "battle") return;
    const battle = battleOf(gs);
    // As `viewOf` reads a view, standing or fallen, without building one.
    const seen = squadSight(battle, gs.seats[0]);
    if (!battle.fog || felt(battle, events) || battle.fighters.some(fighter => isWarband(fighter.owner) && seen(fighter.square))) gs.coop = { ...coop!, enemySeen: true };
}

/**
 * Whether the team felt the enemy in these events, seen or not (§29.3, §31.3):
 * one of its characters hurt one of theirs, or one of its own went down. A
 * hit's damage and a knock-out's points each tell one faction from another —
 * a Rend's 6 is no Realm blow — and the victim of one can be downed by it,
 * leaving nobody to see who struck. So either counts as the sighting.
 */
function felt(battle: BattleState, events: readonly BattleEvent[]): boolean {
    const enemy = (id: number) => isWarband(fighterById(battle, id)?.owner ?? "");
    return events.some(event => {
        switch (event.kind) {
            case "shot":
            case "struck": return enemy(event.fighter) && event.damage > 0 && !enemy(event.target);
            case "fireball":
            case "iceBall":
            case "bile":
            case "dynamite":
            case "thrown":
            case "demolished":
            case "burst": return enemy(event.fighter) && event.targets.some(target => !enemy(target));
            case "downed": return enemy(event.fighter);
            default: return false;
        }
    });
}

/** Refresh every player's last known enemy positions after the battlefield changes. */
export function rememberFogSightings(gs: IRealmArenaSpecificGameState, events: readonly BattleEvent[] = []): void {
    if (!gs.fog || gs.phase !== "battle") return;
    const battle = battleOf(gs);
    const moved = new Map<number, Square[]>();
    for (const event of events) if (event.kind === "moved") {
        const path = moved.get(event.fighter) ?? [];
        moved.set(event.fighter, [...path, ...event.path.slice(path.at(-1) === event.path[0] ? 1 : 0)]);
    }
    // Only Hold Out's warbands hunt by what they remember (§30.3), so only they keep it.
    const viewers = gs.coop?.mission === "holdOut" ? [...gs.seats, ...warbandsFor(gs.seats)] : gs.seats;
    gs.sightings = Object.fromEntries(viewers.map(viewer => {
        const seen = squadSight(battle, viewer);
        const remembered = new Map((gs.sightings?.[viewer] ?? []).map(ghost => [ghost.id, ghost]));

        // Seeing the remembered square proves that stale marker wrong.
        for (const [id, ghost] of remembered) if (seen(ghost.square)) remembered.delete(id);
        for (const fighter of battle.fighters) {
            if (allied(battle, fighter.owner, viewer)) continue;
            if (seen(fighter.square)) {
                // One seen lying down is down, not somewhere to be looked for.
                if (isStanding(fighter)) remembered.set(fighter.id, fogGhost(fighter));
                else remembered.delete(fighter.id);
                continue;
            }
            // A move may finish out of sight. Remember the first hidden
            // square after its last visible step: where it entered fog, not
            // its now-secret destination, and never a square in sight, where
            // it would stand beside whoever is really there. It faces the
            // step it was seen take into the fog, not any it took after.
            const path = moved.get(fighter.id);
            if (!path) continue;
            let entry: { square: Square; facing: Facing } | undefined;
            for (let index = 1; index < path.length; index++) {
                if (seen(path[index - 1]) && !seen(path[index])) entry = { square: path[index], facing: facingTowards(battle.field, path[index - 1], path[index]) };
            }
            if (entry !== undefined) remembered.set(fighter.id, { ...fogGhost(fighter), ...entry });
        }
        return [viewer, [...remembered.values()]];
    }));
}

// ─── What a viewer is told (§27) ────────────────────────────────────────────

/**
 * Which characters a viewer's side saw take part in a command in a fogged
 * battle (§27): their own side's, anyone on a square it sees as the command
 * left the battle, and anyone whose move crossed one — so an enemy that
 * stepped into sight, or out of it, was seen.
 */
export function witnessed(events: readonly BattleEvent[], battle: BattleState, viewerId: string | null): (id: number) => boolean {
    const seen = squadSight(battle, viewerId);
    const saw = new Set(battle.fighters.filter(fighter => allied(battle, fighter.owner, viewerId) || seen(fighter.square)).map(fighter => fighter.id));
    for (const event of events) if (event.kind === "moved" && event.path.some(seen)) saw.add(event.fighter);
    return id => saw.has(id);
}

/** An area event without the characters the viewer didn't see it catch: no id, and no damage keyed by one. */
function unseenOut<E extends { targets: number[]; damage: number; damages?: Record<number, number> }>(event: E, saw: (id: number) => boolean): E {
    if (event.targets.every(saw)) return event;
    const { damages, ...rest } = event;
    const targets = event.targets.filter(saw);
    // A tally of damage that's the same for all says nothing; one that isn't would name the unseen Brute by its absence.
    const kept = damages && targets.some(id => damages[id] !== event.damage) ? { damages: Object.fromEntries(targets.map(id => [id, damages[id]])) } : {};
    return { ...rest, targets, ...kept } as E;
}

/**
 * The events of a command in a fogged battle as one viewer is told them
 * (§27.2) — in their log, their recap and their review. Their own side's
 * doings are theirs in full — an ally's among them, since a side shares its
 * sight (§29.1) — and so is anything done to one of their side, though who
 * did it may be out of sight. Of anyone else, only what the viewer's side saw
 * (`witnessed`): a shot or a blow whose shooter or target it saw, a character
 * it saw going down, healed, marked or on watch. Nothing it didn't see is
 * told at all, not even that it happened. An enemy's move keeps only the
 * squares the viewer's side sees, and only when it ends on one of them: one
 * that ends out of sight is told with no path at all, so the board loses the
 * mover there rather than leaving it where it was last seen. A fireball, a
 * flask or a Demolish is told where the viewer sees some of it land. What's
 * told regardless is what's everyone's: cover blasted away, which is gone for
 * everyone (§22), and points scored, which the scoreboard shows.
 *
 * Sight is read from the battle after the command. In an enemy's command the
 * viewer's side doesn't move, so that's the sight it had all along — or
 * less, if something downed one of them, which then hit one of theirs. In
 * co-op an End turn holds the enemy's turn (§29.4), and its own player is
 * told it this way too, as their teammates are (`outcomeFor`).
 *
 * While a random enemy is `hidden` (§29.3), what its characters did is told
 * `unnamed` too.
 *
 * Here beside the game type rather than with the response it shapes, so the
 * game type can cut the outcome a command returns its sender (`outcomeFor`)
 * and write each player's line of the log (`writeLine`).
 */
export function toldTo(events: readonly BattleEvent[], battle: BattleState, viewerId: string | null, hidden = false): BattleEvent[] {
    const seen = squadSight(battle, viewerId);
    const own = (id: number) => allied(battle, fighterById(battle, id)?.owner, viewerId);
    const saw = witnessed(events, battle, viewerId);
    const told = hidden ? unnamed(events, id => isWarband(fighterById(battle, id)?.owner ?? "")) : events;
    return told.flatMap((event): BattleEvent[] => {
        const keep = (yes: boolean) => yes ? [event] : [];
        switch (event.kind) {
            case "moved": {
                if (own(event.fighter)) return [event];
                if (!saw(event.fighter)) return [];
                const end = event.path.at(-1);
                return [{ ...event, path: end !== undefined && seen(end) ? event.path.filter(seen) : [] }];
            }
            case "fireball":
            case "iceBall":
            case "bile":
            case "dynamite":
            case "thrown":
            case "demolished":
                return saw(event.fighter) || event.targets.some(saw) || areaAround(battle.field, event.at).some(seen) ? [unseenOut(event, saw)] : [];
            case "burst":
                return saw(event.fighter) || event.targets.some(saw) ? [unseenOut(event, saw)] : [];
            case "shot":
            case "struck":
            case "healed":
            case "raised":
            case "marked":
                return keep(saw(event.fighter) || saw(event.target));
            case "spotted":
                return keep(saw(event.fighter) || saw(event.by));
            // A viewer who saw the Queen is told what she did: in full when it saw the
            // hatchling's square too, else only that she used Hatch. One who saw the
            // square and not the Queen is told nothing — the Skitterling simply appears.
            case "hatched":
                return !saw(event.fighter) ? []
                    : saw(event.target) || seen(event.at) ? [event] : [{ kind: "ability", fighter: event.fighter, ability: "hatch" }];
            case "downed":
            case "hunkered":
            case "shieldWall":
            case "watching":
            case "ability":
            case "effect":
            case "burned":
                return keep(saw(event.fighter));
            case "blasted":
            case "scored":
                return [event];
        }
    });
}

// ─── Game type ──────────────────────────────────────────────────────────────

@serializable
export class RealmArenaGameType implements IGameType {
    gameId: uuidString = uuidv4() as uuidString;
    gameType: string = "RealmArena";
    friendlyName: string = "Realm Arena";
    icon: string = "";
    url: string = "realmarena";
    readonly className: string = "RealmArenaGameType";

    /**
     * What a command's own sender is told it did: everything, but in a battle
     * fought in fog of war and not yet over, cut to what their side saw
     * (`toldTo`) — which in co-op is the enemy's turn inside their End turn
     * (§29.8). A shot's or a strike's roll stays: it's theirs, or one aimed at them.
     */
    outcomeFor(gameData: IGameData, outcome: ICommandOutcome, viewerId: string): ICommandOutcome {
        const data = gameData as IRealmArenaGameData;
        // An End turn's parts are the recap's (§29.9), and the enemy's holds
        // its actions whole: the board plays the turn from `events`.
        const { recap: _recap, ...told } = outcome as IRealmArenaOutcome;
        const battle = battleOf(data.specificGameState, data.complete);
        if (!battle.fog || !Array.isArray(told.events)) return told;
        return { ...told, events: toldTo(told.events, battle, viewerId, enemyHidden(data.specificGameState.coop)) } as IRealmArenaOutcome;
    }

    /**
     * The rotation (§17.2): the turn passes round the seats, through the muster
     * and on into the battle without a break, stepping over a seat dropped or
     * wiped out (`nextSeat`). The next battle turn has already begun by now:
     * the command that ended the last one began it (`handOff`), since its
     * burning can end the battle, and only a command's own changes are seen
     * by `CheckGameOver`, which runs before this.
     */
    CheckEndTurn(gameData: IGameData, commandOutcome: ICommandOutcome): void {
        if (!commandOutcome.turnOver) return;
        const data = gameData as IRealmArenaGameData;
        // A warband whose turn is due holds it (docs/games/realm-arena-hold-out.md §3.2).
        const due = data.specificGameState.warbandDue;
        data.currentTurn = due ? ENEMY_TURN_SEAT : nextSeat(data, data.currentTurn);
        // Nothing on the stack can be restored past a hand-off (docs/undo.md).
        clearUndo(data.specificGameState);
        markDirty(gameData);
    }

    /**
     * The end of the battle (§5.1): the turn limit played out (§13.8), or at
     * most one side left standing. The winner is whoever the tie-break chain
     * puts first, so there always is one — passing over anyone dropped, whose
     * score stands in the final line but who wasn't there at the end. In
     * co-op it's one ending for the whole team (§29.5, `endInCoop`).
     */
    CheckGameOver(gameData: IGameData): boolean {
        const data = gameData as IRealmArenaGameData;
        const gs = data.specificGameState;
        if (gs.phase !== "battle") return false;
        const order = data.gameState.turnOrder;
        const battle = battleOf(gs);
        if (!battleIsOver(gs)) return false;
        // The fog lifts as the battle ends (§27.1), on the log too.
        tellEveryone(data.gameState);
        if (gs.coop) {
            endInCoop(data, battle, gs.coop);
            return true;
        }

        const ranked = standings(battle, order, gs.scores);
        const winner = ranked.find(userId => !isDropped(data, userId)) ?? ranked[0];
        data.complete = true;
        data.winner = winner;
        data.currentTurn = '';
        data.gameState.history.unshift({
            text: `The battle is over: ${ranked.map(userId => `${userToken(userId)} ${pluralize(gs.scores[userId] ?? 0, "point")}`).join(", ")}`,
        });
        data.gameState.history.unshift(playerHistory(winner, "wins the battle"));
        return true;
    }
}

/**
 * A co-op battle's ending (§29.5): the team wins if its score — its players'
 * added together — beats the enemy's, which is `standings` read by side, with
 * the warbands' seats after the players' so a battle level all the way goes
 * to the enemy, holding the field. One ending for everybody, `teamwin` or
 * `teamloss` (`endAsTeam`), with the final score as its detail — and the
 * difficulty, when it wasn't Normal (§30.5). The fog lifts
 * as the battle ends (§27.1), and a random enemy's faction with it (§29.3), so
 * the final line names it.
 */
function endInCoop(data: IRealmArenaGameData, battle: BattleState, coop: IRealmArenaCoop): void {
    const gs = data.specificGameState;
    const { won, detail, roundsLeft }: CoopEnding = coop.mission === "holdOut"
        // Only ever asked once the battle is over, which in Hold Out is when it has an ending.
        ? holdOutEnding(gs)!
        : holdTheCentreEnding(data, battle, coop);
    if (roundsLeft !== undefined) breakTheBrood(data, roundsLeft);
    if (won && nestsProduce(coop.mission, gs)) awardStars(data);
    const onDifficulty = coop.difficulty ? `, on ${DIFFICULTY_NAMES[coop.difficulty]}` : "";
    endAsTeam(data, won ? "teamwin" : "teamloss", `The team ${won ? "wins" : "loses"} the battle`, `${detail}${onDifficulty}`);
}

/** How a co-op battle has ended: won or lost, the result's detail, and in a Hold Out won by breaking the Brood the rounds left for its bonus (realm-arena-hold-out.md §5.4). */
type CoopEnding = { won: boolean; detail: string; roundsLeft?: number };

/** How a battle of Hold the Centre has ended (§29.5), once it's over, with its final line written. */
function holdTheCentreEnding(data: IRealmArenaGameData, battle: BattleState, coop: IRealmArenaCoop): { won: boolean; detail: string } {
    const gs = data.specificGameState;
    const warbands = warbandsFor(gs.seats);
    const [team, enemy] = [sideScore(battle, gs.scores, TEAM_SIDE), sideScore(battle, gs.scores, ENEMY_SIDE)];
    const won = !isWarband(standings(battle, [...gs.seats, ...warbands], gs.scores)[0]);
    const foe = enemyNameOf(coop.enemy, gs);
    data.gameState.history.unshift({
        text: `The battle is over: the team ${pluralize(team, "point")} (${gs.seats.map(userId => `${userToken(userId)} ${gs.scores[userId] ?? 0}`).join(", ")}), ${foe} ${enemy}`,
    });
    // Level scores went to whoever had more left standing, then to the enemy.
    const detail = team !== enemy ? `${pluralize(team, "point")} to ${enemy}`
        : `${pluralize(team, "point")} each, ${standingPoints(battle, TEAM_SIDE) > standingPoints(battle, ENEMY_SIDE)
            ? "with more of the team left standing" : "and the enemy held the field"}`;
    return { won, detail };
}

/** Whether the battle is over (§5.1). Hold Out goes on through an enemy wiped out between waves (§30.3). */
function battleIsOver(gs: IRealmArenaSpecificGameState): boolean {
    if (gs.coop?.mission !== "holdOut") return isBattleOver(battleOf(gs), gs.seats, gs.roundsPlayed, { mission: gs.coop?.mission, rulesVersion: gs.rulesVersion });
    return holdOutEnding(gs) !== undefined;
}

/**
 * How a battle of Hold Out has ended, if it has (§30.3): lost the moment
 * nobody of the team is standing; won once the last round is played, or once
 * the last wave has landed and nobody of the enemy is standing.
 */
function holdOutEnding(gs: IRealmArenaSpecificGameState): CoopEnding | undefined {
    const rounds = battleRoundsOf(gs);
    const standing = sidesStanding(battleOf(gs));
    const round = Math.min(gs.roundsPlayed + 1, rounds);
    if (!standing.includes(TEAM_SIDE)) return { won: false, detail: `overrun in round ${round}` };
    if (nestsProduce(gs.coop?.mission, gs)) return broodEnding(gs, round, rounds);
    if (gs.roundsPlayed >= rounds) return { won: true, detail: `held out for all ${rounds} rounds` };
    if (round >= lastWaveRound(rounds) && !standing.includes(ENEMY_SIDE)) return { won: true, detail: `beat the last wave in round ${round}` };
    return undefined;
}

/**
 * How a Hold Out against nests that produce the enemy has ended, if it has
 * (realm-arena-hold-out.md §5.4), the team having someone standing: lost the
 * moment the Shrine falls; won the moment the last nest falls, with the rounds
 * left before the cap for the bonus; won, too, once the last round is played.
 */
function broodEnding(gs: IRealmArenaSpecificGameState, round: number, rounds: number): CoopEnding | undefined {
    const shrine = shrineOf(gs);
    if (shrine && !isStanding(shrine)) return { won: false, detail: `the Shrine fell in round ${round}` };
    if (warbandsFor(gs.seats).every(owner => standingNestsOf(gs, owner).length === 0)) return { won: true, detail: `broke the Brood in round ${round}`, roundsLeft: rounds - round };
    if (gs.roundsPlayed >= rounds) return { won: true, detail: `held the Shrine for all ${rounds} rounds` };
    return undefined;
}

/**
 * The Brood breaks (realm-arena-hold-out.md §5.4): whatever of it still stands
 * scatters, leaving the board with nobody scoring for it, and the team scores
 * `ROUND_BONUS` for each round left before the cap, shared evenly among its
 * players still in the battle. Run once, as the battle ends.
 */
function breakTheBrood(data: IRealmArenaGameData, roundsLeft: number): void {
    const gs = data.specificGameState;
    const fleeing = new Set(gs.fighters.filter(fighter => isWarband(fighter.owner) && isCombatant(fighter, gs)));
    const scattered = fleeing.size;
    gs.fighters = gs.fighters.filter(fighter => !fleeing.has(fighter));
    const bonus = (ruleValuesOf(gs).ROUND_BONUS ?? 0) * roundsLeft;
    const players = activeTurnOrder(data);
    if (bonus > 0 && players.length > 0) gs.scores = { ...gs.scores, ...Object.fromEntries(players.map(seat => [seat, (gs.scores[seat] ?? 0) + bonus / players.length])) };
    const fled = scattered > 0 ? `, and the ${pluralize(scattered, "character")} of it still standing ${scattered === 1 ? "scatters" : "scatter"}` : "";
    data.gameState.history.unshift({ text: `The last nest falls: the Brood breaks${fled}` });
    if (bonus > 0) data.gameState.history.unshift({ text: `The team scores ${pluralize(bonus, "point")} for breaking it with ${pluralize(roundsLeft, "round")} to spare` });
}

/**
 * A won Hold Out's stars (realm-arena-hold-out.md §6), kept on the state as the
 * battle ends, after the Brood has broken, and told to everyone: the battle is
 * over, so the fog has lifted on what earned them.
 */
function awardStars(data: IRealmArenaGameData): void {
    const gs = data.specificGameState;
    gs.stars = holdOutStars(gs.fighters, gs);
    data.gameState.history.unshift({ text: `The team earns ${gs.stars.length} of ${HOLD_OUT_STARS.length} stars: ${gs.stars.map(star => HOLD_OUT_STAR_INFO[star].name).join(", ")}` });
}

/**
 * The command version from which every Hold Out wave is a character bigger
 * than the last (§30.10): an End turn played before it lands a wave that only
 * refills each warband to its squad, on a replay too. Never moves once
 * shipped: later versions keep growing waves.
 */
const GROWING_WAVES_VERSION = 5;

/**
 * The strength a warband is brought up to by the wave landing as `round`
 * begins (§30.3, §30.10): its squad, and one character more for every wave
 * landed so far — the squad's own characters again, in its order, the first
 * after the last. So a wave always has someone to bring, however few of the
 * enemy the team has downed. `growing` false is the squad alone, as every
 * wave before growing waves was.
 */
export function waveStrength(squad: readonly CharacterId[], round: number, growing = true): CharacterId[] {
    const extra = growing && squad.length > 0 ? wavesLanded(round) : 0;
    return [...squad, ...Array.from({ length: extra }, (_, k) => squad[k % squad.length])];
}

/**
 * What a themed wave landing as `round` begins has to spend (§39.6): the
 * warband's own budget and `WAVE_GROWTH_POINTS` for every wave landed by then,
 * the warbands' own muster counted as the first (as `WaveRecord` counts it), so
 * the round-4 wave has 15 more than the squad cost; less 15 for each of the
 * warband's nests the team has destroyed since its last wave (§39.7), never
 * below half. Without an owner, the whole budget: fog's ceiling.
 */
export function waveBudgetOf(gs: IRealmArenaSpecificGameState, round: number, owner?: string): number {
    const grown = warbandBudgetOf(gs) + (ruleValuesOf(gs).WAVE_GROWTH_POINTS ?? 0) * wavesLanded(round);
    // Each of the warband's nests destroyed since its last wave takes points off, never leaving less than half (§39.7).
    const taken = (ruleValuesOf(gs).NEST_POINTS ?? 0) * (owner === undefined ? 0 : gs.nestsDestroyed?.[owner] ?? 0);
    return Math.max(Math.ceil(grown / 2), grown - taken);
}

/**
 * What a wave brings a warband up to, landing as `round` begins (§30.10, §39.6):
 * its faction's themed purchase where its catalogue gives it themes, otherwise `waveStrength`'s squad and growth.
 */
function waveBuyOf(gs: IRealmArenaSpecificGameState, round: number, growing: boolean, owner?: string): CharacterId[] {
    const faction = factionById(gs.coop?.enemy, gs);
    return faction.waves ? wavePurchase(faction, waveBudgetOf(gs, round, owner), round, gs) : waveStrength(warbandSquad(gs), round, growing);
}

/**
 * The reinforcements one warband can place in its deployment zone in the wave
 * landing as `round` begins: the one landing now, unless told otherwise.
 */
export function waveOf(gs: IRealmArenaSpecificGameState, owner: string, growing: boolean, round = gs.roundsPlayed + 1): Fighter[] {
    // Where nests produce the enemy, no wave lands (realm-arena-hold-out.md §5.1).
    if (gs.coop?.mission !== "holdOut" || nestsProduce(gs.coop.mission, gs)) return [];
    const warband = warbandsFor(gs.seats).indexOf(owner);
    if (warband < 0) return [];
    const field = battlefieldById(gs.map);
    const planned = readyMadeMuster(field, gs.seats.length + warband, waveBuyOf(gs, round, growing, owner));
    const missing = [...planned];
    // A hatchling (§39.5) is a body on top of the squad, not one the wave would have brought.
    for (const fighter of gs.fighters.filter(one => one.owner === owner && isCombatant(one, gs) && one.hatchedBy === undefined)) {
        const index = missing.findIndex(pick => pick.character === fighter.character);
        if (index >= 0) missing.splice(index, 1);
    }
    const faction = factionById(gs.coop?.enemy, gs);
    if (faction.waves) {
        // A themed wave never takes a warband past the cap, survivors and hatchlings counted (§39.6).
        missing.splice(Math.max(0, (ruleValuesOf(gs).WAVE_CAP ?? Infinity) - gs.fighters.filter(one => one.owner === owner && isCombatant(one, gs)).length));
    }
    const preferred = planned.map(pick => pick.square);
    const zone = freeSquares(gs, [...preferred, ...field.deployments[gs.seats.length + warband].filter(square => !preferred.includes(square))]);
    let nextId = nextFighterId(gs.fighters);
    return missing.slice(0, zone.length).map((pick, index) => newFighter(nextId++, owner, pick.character, zone[index], pick.item ?? null, pick.option, undefined, undefined, gs));
}

/**
 * The command version from which the team rallies as each Hold Out wave lands
 * (§30.11): every character of it still standing regains half its HP, rounded
 * down. An End turn played before it lands a wave that heals nobody, on a
 * replay too. Never moves once shipped.
 */
const RALLYING_VERSION = 6;

/** What the team's characters standing as a wave lands regain (§30.11): half their HP, rounded down, never past full. */
function rally(gs: IRealmArenaSpecificGameState): void {
    for (const fighter of gs.fighters) {
        if (isWarband(fighter.owner) || !isStanding(fighter)) continue;
        fighter.hp = rallyHp(fighter, gs);
    }
}

/**
 * The map's nest squares (§39.7) for each warband, in the warbands' order, for a
 * Hold Out battle whose enemy has nests on a map that places them: undefined
 * otherwise. The one place that decides whether this battle has any.
 */
function nestSitesOf(gs: IRealmArenaSpecificGameState): readonly (readonly Square[])[] | undefined {
    if (gs.coop?.mission !== "holdOut" || !factionById(gs.coop.enemy, gs).nest) return undefined;
    // From rules version 13 the ruleset says where they stand, not the map (realm-arena-hold-out.md §5.1).
    const sites = holdOutSitesOf(gs)?.nests ?? battlefieldById(gs.map).nests;
    return sites && sites.some(squares => squares.length > 0) ? sites : undefined;
}

/**
 * The battle's Hold Out sites in its own rules version (realm-arena-hold-out.md
 * §5.1, §5.2), read into squares: each warband's nests and the Shrine's square.
 * Undefined where the ruleset lists none for the map — every version before
 * 13, whose nests are the map's own.
 */
function holdOutSitesOf(gs: Pick<IRealmArenaSpecificGameState, "map" | "rulesVersion">): { nests: Square[][]; shrine: Square } | undefined {
    const sites = ruleValuesOf(gs).HOLD_OUT_SITES?.[gs.map];
    if (!sites) return undefined;
    const field = battlefieldById(gs.map);
    const square = ({ col, row }: { col: number; row: number }): Square => {
        const at = squareAt(field, col, row);
        if (at === undefined) throw new Error(`Realm Arena: a Hold Out site off the ${field.name}`);
        return at;
    };
    return { nests: sites.nests.map(cells => cells.map(square)), shrine: square(sites.shrine) };
}

/**
 * The Shrine the team defends (realm-arena-hold-out.md §5.2), as it stands from
 * the first muster on its site, last of all: `SHRINE_HP` and
 * `SHRINE_HP_PER_PLAYER` for each player. None outside a Hold Out whose nests
 * produce the enemy.
 */
function shrineFighter(gs: IRealmArenaSpecificGameState, fighters: readonly Fighter[]): Fighter[] {
    const square = nestsProduce(gs.coop?.mission, gs) ? holdOutSitesOf(gs)?.shrine : undefined;
    if (square === undefined) return [];
    const { SHRINE_HP = 0, SHRINE_HP_PER_PLAYER = 0 } = ruleValuesOf(gs);
    const hp = SHRINE_HP + SHRINE_HP_PER_PLAYER * gs.seats.length + holdOutDifficultyOf(gs).shrineHp;
    return [{ ...newFighter(nextFighterId(fighters), SHRINE_OWNER, "shrine", square, null, undefined, undefined, false, gs), hp, maxHp: hp }];
}

/** Warband `owner`'s nests still standing (§39.7), in id order. */
const standingNestsOf = (gs: IRealmArenaSpecificGameState, owner: string): Fighter[] =>
    gs.fighters.filter(fighter => fighter.owner === owner && isStructure(fighter, gs) && isStanding(fighter)).sort((a, b) => a.id - b.id);

/**
 * The nests an enemy that has them stands on the map's nest squares at the first
 * muster (§39.7): each warband's own, in its zone's order, with the ids after
 * everyone else's. None in a battle that isn't Hold Out, on a map without
 * them, or against a faction with none.
 */
function nestFighters(gs: IRealmArenaSpecificGameState, fighters: readonly Fighter[]): Fighter[] {
    const sites = nestSitesOf(gs);
    const nest = sites && factionById(gs.coop?.enemy, gs).nest;
    if (!sites || !nest) return [];
    let nextId = nextFighterId(fighters);
    // Where nests produce the enemy, the difficulty moves their HP (realm-arena-hold-out.md §6).
    const step = nestsProduce(gs.coop?.mission, gs) ? holdOutDifficultyOf(gs).nestHp : 0;
    const hp = rulesetOf(gs).CHARACTERS[nest].hp + step;
    return warbandsFor(gs.seats).flatMap((owner, k) => (sites[k] ?? []).map(square => ({
        ...newFighter(nextId++, owner, nest, square, null, undefined, undefined, false, gs),
        ...(step !== 0 ? { hp, maxHp: hp } : {}),
    })));
}

/**
 * The squares of every nest the enemy stands on this map (§39.7), flat, in
 * the warbands' order: the map's own, wherever the faction has nests — none
 * otherwise. The response sends them (`nestSquares`) once the team knows its
 * enemy, since a nest on the field names the Swarm.
 */
export function nestSquaresOf(gs: IRealmArenaSpecificGameState): Square[] | undefined {
    return nestSitesOf(gs)?.flat();
}

/**
 * The warband's destroyed nests grow back at full HP as its wave lands
 * (§39.7), on their map squares — each nest's own, by its place among the
 * warband's structures as `nestFighters` stood them — or, where someone is
 * standing on one, the free square nearest it, ties to the lower one. Run
 * after the wave is placed.
 */
function regrowNests(gs: IRealmArenaSpecificGameState, owner: string): boolean {
    const { field } = battleOf(gs);
    const sites = nestSitesOf(gs)?.[warbandsFor(gs.seats).indexOf(owner)];
    const own = gs.fighters.filter(fighter => fighter.owner === owner && isStructure(fighter, gs)).sort((a, b) => a.id - b.id);
    let grew = false;
    own.forEach((nest, index) => {
        if (isStanding(nest)) return;
        // Not `freeSquares`: a fallen nest keeps its square too, so two regrowing at once never share one.
        const taken = new Set(gs.fighters.filter(fighter => fighter.id !== nest.id && (isStanding(fighter) || isStructure(fighter, gs))).map(fighter => fighter.square));
        const roomy = (square: Square) => field.tiles[square].terrain.standable && !taken.has(square);
        const home = sites?.[index] ?? nest.square;
        const square = roomy(home) ? home
            : field.tiles.map((_, at) => at).filter(roomy)
                .sort((a, b) => distance(field, home, a) - distance(field, home, b) || a - b)[0];
        // Nowhere at all to grow on a full map: it stays down.
        if (square === undefined) return;
        nest.square = square;
        nest.hp = maxHpOf(nest, gs);
        grew = true;
    });
    return grew;
}

/**
 * Stands `character` for `owner` on the free square next to one of `nests`
 * that Hatch would pick (`hatchSquares`) from the warband's own view, trying
 * them from `start` round; with 0 AP, so it acts from its warband's next turn.
 * False when no nest has room, in truth: a hidden character holds its square.
 */
function standByNest(gs: IRealmArenaSpecificGameState, owner: string, character: CharacterId, nests: readonly Fighter[], start: number): boolean {
    const battle = battleOf(gs);
    const view = viewOf(battle, owner);
    for (let tried = 0; tried < nests.length; tried++) {
        const square = hatchSquares(view, nests[(start + tried) % nests.length]).find(one => freeSquares(battle, [one]).length > 0);
        if (square === undefined) continue;
        gs.fighters = [...gs.fighters, newFighter(nextFighterId(gs.fighters), owner, character, square, null, undefined, undefined, false, gs)];
        return true;
    }
    return false;
}

/**
 * What a horde warband's nests produce as its turn begins (realm-arena-hold-out.md
 * §5.1): each standing nest adds `spawnThreatOf` the round to its banked threat,
 * spent at once on the round's theme (`hordeSpawn`), within the horde's caps.
 * What it buys stands next to its nests, one nest after another; what finds no
 * room isn't bought. What's left stays banked (`threat`), the server's alone.
 */
function spawn(gs: IRealmArenaSpecificGameState, owner: string): void {
    if (!nestsProduce(gs.coop?.mission, gs)) return;
    const nests = standingNestsOf(gs, owner);
    const round = gs.roundsPlayed + 1;
    const theme = spawnThemeOf(factionById(gs.coop?.enemy, gs), round, gs);
    if (nests.length === 0 || !theme) return;
    const banked = (gs.threat?.[owner] ?? 0) + nests.length * spawnThreatOf(round, gs);
    const { bought, left } = hordeSpawn(theme, banked, hordeCountOf(gs, owner), gs);
    const { CHARACTERS } = rulesetOf(gs);
    let unspent = left;
    bought.forEach((character, index) => {
        if (!standByNest(gs, owner, character, nests, index)) unspent += CHARACTERS[character].threat ?? 0;
    });
    gs.threat = { ...gs.threat, [owner]: unspent };
}

/**
 * The start of a round where nests produce the enemy (realm-arena-hold-out.md
 * §5.1, §5.3), in place of a wave: the theme moves on, told to everyone, as its
 * rounds are public; the elites on the schedule stand by their warbands' nests,
 * told to nobody, since who fields one says whose nests still stand; a rally is
 * earned on the schedule; and a banked rally is taken, unless one was taken
 * as the last round began.
 */
function beginRound(data: IRealmArenaGameData): void {
    const gs = data.specificGameState;
    const round = gs.roundsPlayed + 1;
    const faction = factionById(gs.coop?.enemy, gs);
    const theme = spawnThemeOf(faction, round, gs);
    if (theme && round > 1 && theme !== spawnThemeOf(faction, round - 1, gs)) data.gameState.history.unshift({ text: `${theme.name} begins: the nests produce it from now on` });
    const warbands = warbandsFor(gs.seats);
    const nests = warbands.map(owner => standingNestsOf(gs, owner));
    // Not held to HORDE_REAL_CAP: a warband of four Ravagers would otherwise keep the Queen away for good (§5.6).
    for (const { warband, elite } of eliteArrivals(faction, round, nests.map(standing => standing.length))) standByNest(gs, warbands[warband], elite, nests[warband], 0);
    if (ruleValuesOf(gs).RALLY_ROUNDS?.includes(round)) earnRally(data, "The team earns a rally");
    if ((gs.ralliesBanked ?? 0) > 0 && rested(gs, round)) {
        gs.ralliesBanked = (gs.ralliesBanked ?? 0) - 1;
        gs.lastRally = round;
        oweRally(data);
    }
    noteSighting(gs);
}

/**
 * Every player of the team still in the battle owes a rally choice (§39.4),
 * made as their next turn begins: the choices as the battle offers them, Mend
 * among them where it has a Shrine (realm-arena-hold-out.md §5.3).
 */
function oweRally(data: IRealmArenaGameData): void {
    const gs = data.specificGameState;
    const playing = activeTurnOrder(data);
    gs.rallyOwed = gs.seats.filter(seat => playing.includes(seat));
    const choices = shrineOf(gs) ? "rally the squad, reinforce with a fallen character, resupply, or mend the Shrine" : "rally the squad, reinforce with a fallen character, or resupply";
    data.gameState.history.unshift({ text: `The team must each choose how to rally: ${choices}` });
}

/** Whether a rally may be taken as `round` begins (realm-arena-hold-out.md §5.3): none was taken as the round before it began. */
const rested = (gs: IRealmArenaSpecificGameState, round: number): boolean => gs.lastRally !== round - 1;

/** One more rally banked for the team (realm-arena-hold-out.md §5.3), with the line that says what earned it: public, as everyone saw it. */
function earnRally(data: IRealmArenaGameData, text: string): void {
    const gs = data.specificGameState;
    gs.ralliesBanked = (gs.ralliesBanked ?? 0) + 1;
    data.gameState.history.unshift({ text });
}

/**
 * A rally for each warband whose last nest fell in these events
 * (realm-arena-hold-out.md §5.3), where nests produce the enemy: the warband is
 * broken. Run after the events' own line, so the rally reads after what earned
 * it. Not once the Brood itself has broken: the battle is over.
 */
function noteBroken(data: IRealmArenaGameData, events: readonly BattleEvent[]): void {
    const gs = data.specificGameState;
    if (!nestsProduce(gs.coop?.mission, gs) || battleIsOver(gs)) return;
    const owners = new Set(events.flatMap(event => {
        if (event.kind !== "downed") return [];
        const nest = gs.fighters.find(fighter => fighter.id === event.fighter);
        return nest && isWarband(nest.owner) && isStructure(nest, gs) ? [nest.owner] : [];
    }));
    for (const owner of owners) if (standingNestsOf(gs, owner).length === 0) earnRally(data, "A warband's last nest falls, and the team earns a rally");
}

/**
 * The round the team's next rally is taken in (realm-arena-hold-out.md §5.3),
 * where nests produce the enemy: the next round, if one is banked and none was
 * taken as this one began, or the one after; otherwise the next on the
 * schedule, put back a round if it would follow a rally taken now. Undefined
 * outside such a battle, and when no rally is to come before the cap.
 */
export function nextRallyOf(gs: IRealmArenaSpecificGameState): number | undefined {
    if (gs.phase !== "battle" || !nestsProduce(gs.coop?.mission, gs)) return undefined;
    const round = gs.roundsPlayed + 1;
    const after = (next: number) => rested(gs, next) ? next : next + 1;
    const scheduled = ruleValuesOf(gs).RALLY_ROUNDS?.find(one => one > round);
    const next = (gs.ralliesBanked ?? 0) > 0 ? after(round + 1) : scheduled === undefined ? undefined : after(scheduled);
    return next !== undefined && next <= battleRoundsOf(gs) ? next : undefined;
}

/** The wave due as the round `roundsPlayed` has just reached begins, if one is (§30.3). `version` is the End turn's that lands it. */
function landWave(data: IRealmArenaGameData, version: number): void {
    const gs = data.specificGameState;
    if (gs.coop?.mission !== "holdOut" || !waveArrives(gs.roundsPlayed + 1, battleRoundsOf(gs))) return;
    let regrown = false;
    for (const owner of warbandsFor(gs.seats)) {
        gs.fighters.push(...waveOf(gs, owner, version >= GROWING_WAVES_VERSION));
        regrown = regrowNests(gs, owner) || regrown;
    }
    // What the nests destroyed took off this wave is spent: they've grown back (§39.7).
    const witnessed = gs.nestsSeenDestroyed ?? 0;
    if (gs.nestsDestroyed) gs.nestsDestroyed = undefined;
    if (gs.nestsSeenDestroyed) gs.nestsSeenDestroyed = undefined;
    // The scheduled wave is public even when every deployment square is
    // blocked; its line must not reveal which hidden warbands found room.
    // A themed wave is told by name once the team knows whom it fights: the name would give a hidden enemy away.
    const theme = enemyKnown(gs.coop) ? waveThemeOf(factionById(gs.coop?.enemy, gs), gs.roundsPlayed + 1) : undefined;
    data.gameState.history.unshift({ text: theme ? `${theme.name} arrives` : `A fresh wave of ${enemyNameOf(enemyKnown(gs.coop) ? gs.coop.enemy : undefined, gs)} arrives` });
    // Only where the team knows its enemy: nests exist against the Swarm alone, so the line would name it. In fog, only once it saw one fall: it can't have seen one grow back.
    if (regrown && enemyKnown(gs.coop) && (!gs.fog || witnessed > 0)) data.gameState.history.unshift({ text: "The nests regrow" });
    if (ruleValuesOf(gs).RALLY_CHOICE) {
        // From rules version 12 nobody is healed by the wave itself: every
        // player of the team still in the battle owes a choice (§39.4), made
        // as their next turn begins.
        oweRally(data);
    } else if (version >= RALLYING_VERSION) {
        rally(gs);
        data.gameState.history.unshift({ text: "The team rallies: everyone standing regains half their HP" });
    }
    noteSighting(gs);
}

/**
 * The next Hold Out wave as the team is told of it (§30.11): the round it
 * lands in, and how many of the enemy it would bring if it landed now — the
 * whole battlefield in sight. In fog of war the team can't count who is down
 * or where there's room, so it's told only how many it brings at most, and
 * nothing at all while a random enemy is unseen: its size would name the
 * faction. Undefined outside Hold Out's battle, and once the last has landed.
 */
export function nextWaveOf(gs: IRealmArenaSpecificGameState): NextWave | undefined {
    if (gs.coop?.mission !== "holdOut" || gs.phase !== "battle" || nestsProduce(gs.coop.mission, gs)) return undefined;
    const rounds = battleRoundsOf(gs);
    const round = nextWaveRound(gs.roundsPlayed + 1, rounds);
    if (round === undefined) return undefined;
    if (enemyHidden(gs.coop)) return { round };
    // A themed wave (§39.6) is named, in fog too: once the enemy is known its themes are no secret.
    const name = waveThemeOf(factionById(gs.coop?.enemy, gs), round)?.name;
    const named = name === undefined ? {} : { name };
    // Growing: every End turn played from here on is the current version's.
    // A count the placement can't work out costs the line its count, never
    // the board its response.
    // What the nests the team has destroyed have cost it (§39.7), told once the enemy is known: the count shrinks with them where it's exact, and stays the ceiling in fog.
    // In fog only those it saw fall: a nest down out of its sight isn't its to know.
    const nests = gs.fog ? gs.nestsSeenDestroyed ?? 0 : Object.values(gs.nestsDestroyed ?? {}).reduce((sum, count) => sum + count, 0);
    const cost = nests > 0 ? { nestsDestroyed: nests } : {};
    if (!gs.fog) {
        try {
            return { round, ...named, arriving: warbandsFor(gs.seats).reduce((sum, owner) => sum + waveOf(gs, owner, true, round).length, 0), ...cost };
        } catch (error) {
            console.error("Realm Arena: the next wave couldn't be counted", error);
            return { round, ...named, ...cost };
        }
    }
    // Never reduced by owner: the ceiling doesn't say where a nest has fallen.
    return { round, ...named, arriving: warbandsFor(gs.seats).length * waveBuyOf(gs, round, true).length, upTo: true, ...cost };
}

// ─── Commands ───────────────────────────────────────────────────────────────

/**
 * The outcome of a turn ending, a muster or an End turn. Solo (§30.6) has one
 * seat, so the turn comes straight back to the player who ended it: that's no
 * hand-off, so nobody is pushed "your move" a moment after their own, but the
 * turn is still over for the clock and for the achievements judged as one ends
 * (`timerRestarts`), as in Fires Out's solitaire mode.
 */
function turnEnded(gs: IRealmArenaSpecificGameState): ICommandOutcome {
    return { validMove: true, turnOver: gs.seats.length > 1, timerRestarts: true };
}

/** The squad, and where each character stands (§17.2). Sealed until every player has mustered. */
@serializable
export class RealmArenaMuster implements IGameCommand {
    id: uuidString = uuidv4() as uuidString;
    timestamp: string = (new Date()).toISOString();
    gameId: uuidString = NIL_UUID as uuidString;
    senderId: string = "Unknown";
    senderUsername: string = "Unknown";
    picks: MusterPick[] = [];
    /** The faction the squad is mustered from (B6): one the host allowed. The battle's first when absent, as every muster before the choice was. */
    faction?: FactionId;
    readonly className = "RealmArenaMuster";

    // Says nothing about the squad: the match review prints this to everyone.
    myString() { return "mustered their squad"; }

    async Execute(gameData: IGameData): Promise<ICommandOutcome> {
        const data = gameData as IRealmArenaGameData;
        const gs = data.specificGameState;
        if (!onTurn(data, this.senderId, "muster")) return INVALID;
        const order = data.gameState.turnOrder;
        const seat = order.indexOf(this.senderId);
        const musters = gs.musters ?? [];
        // Seat order, one turn each, so a player's seat is the next muster.
        if (seat !== musters.length) return INVALID;
        const field = battlefieldById(gs.map);
        // From a faction the host allowed (B6), and held to its roster (§29.3)
        // and the ranks the battle was created with, never to anything sent (§23.3).
        const allowed = playableFactions(gs);
        const faction = this.faction ?? allowed[0];
        if (!allowed.includes(faction)) return INVALID;
        const ranks = gs.mastery?.[this.senderId] ?? {};
        if (musterRefusal(field, seat, this.picks, budgetOf(gs), ranks, rulesetOf(gs).FACTIONS[faction], gs) !== undefined) return INVALID;

        // Exactly what was checked, and nothing else a request carried.
        this.picks = this.picks.map(pickOf);
        this.faction = faction;
        musters.push({ owner: this.senderId, faction, picks: this.picks });
        gs.musters = musters;
        data.gameState.history.unshift(playerHistory(this.senderId, this.myString()));

        if (musters.length === order.length) {
            // In co-op the warbands muster last, each the enemy's ready-made
            // squad for the difficulty in the zone opposite its player's (§29.7, §30.5).
            if (gs.coop) {
                const squad = warbandSquad(gs);
                musters.push(...order.map((_, k) => ({ owner: warbandOwner(k), picks: readyMadeMuster(field, order.length + k, squad) })));
            }
            // Every squad joins the battlefield at once, ids in seat order, the warbands' last.
            // In a stout Hold Out the team's characters have more HP than their
            // character's (`stoutTeam`); the warbands' keep theirs.
            const stout = stoutTeam(gs.coop?.mission, gs.rulesVersion);
            const holdOut = gs.coop?.mission === "holdOut";
            gs.fighters = musters.flatMap(({ owner, picks }) => picks.map(pick => ({ owner, pick })))
                .map(({ owner, pick }, id) => {
                    const fighter = newFighter(id, owner, pick.character, pick.square, pick.item ?? null, pick.option, pick.loadout, stout && !isWarband(owner), gs);
                    // Remembered for a Resupply (§39.4): Hold Out's team alone, so no other battle holds, or sends, what a sealed muster bought.
                    return fighter.item && holdOut && !isWarband(owner) && ruleValuesOf(gs).RALLY_CHOICE ? { ...fighter, musteredItem: fighter.item } : fighter;
                });
            // The Swarm's nests stand from the first muster, last of all (§39.7), then the team's Shrine (realm-arena-hold-out.md §5.2).
            gs.fighters.push(...nestFighters(gs, gs.fighters));
            gs.fighters.push(...shrineFighter(gs, gs.fighters));
            gs.musters = [];
            gs.phase = "battle";
            data.gameState.history.unshift({ text: "The squads take the field, and the battle begins" });
            // The first seat's turn begins. Nobody has an effect yet, so
            // nothing happens but fresh AP.
            gs.fighters = startTurn(battleOf(gs), order[0]).fighters;
            noteSighting(gs);
        }
        markDirty(gameData);
        return turnEnded(gs);
    }
}

/**
 * What an action or an End turn did, in order: for the board to show coming
 * back (§17.3 PR 7), and the recap to tell. Recomputed on a replay, so never
 * persisted.
 */
export interface IRealmArenaOutcome extends ICommandOutcome {
    events: BattleEvent[];
    /**
     * What the recap's rows need beyond `events`: an End turn's parts (§29.9)
     * — in co-op the warband's turn it held (§29.4), step by step, and what
     * happened as the next turn began, burning (§20.2), their events in
     * `events` too — and, in fog of war, what each player was told of it all
     * (§27.2). Never sent: `outcomeFor` leaves it out of a command's own
     * response, and a review reads only `events`.
     */
    recap?: {
        enemy?: EnemyTurn;
        /**
         * The warbands' turns after `enemy`'s, when they take their turns in a
         * block (`IRealmArenaCoop.teamBlocks`, §29.4): one End turn plays them
         * all. Absent when there is only the one.
         */
        thenEnemy?: EnemyTurn[];
        started?: BattleEvent[];
        /** In fog, what each player was told of what happened as the next turn began (§27.2). */
        startedTold?: Told;
        /**
         * In fog, what each player was told of an action (§27.2): the events
         * its line of the log for them was written from. On an End turn in
         * co-op, of the player's own End turn alone, before the warband's.
         */
        told?: Told;
    };
}

/** One of a warband's actions, as it was checked, what it did, and in fog what each player was told of it. */
export interface EnemyStep {
    action: Action;
    events: BattleEvent[];
    told?: Told;
    /**
     * The board as the action left it, for a review that plays the turn one
     * action at a time. Taken as it's played, never stored, and never sent as
     * it is: each viewer's is drawn from it (`stepOutcomeToModel`).
     */
    after?: RealmArenaBoard;
}

/**
 * A warband's turn, as it was played (§29.4): what burning did as it began,
 * each action it took, and what its End turn did — absent when the battle
 * was over before it came to one. Each part that happened wrote the log a
 * line of its own, in that order: the burning only when there was some, one
 * line an action, and one for the End turn — in fog, the burning and each
 * action only for the players told of it (§27.2).
 */
export interface EnemyTurn {
    owner: string;
    started: BattleEvent[];
    /** In fog, what each player was told of the burning as it began (§27.2). */
    startedTold?: Told;
    /** The board once the burning had done what it did, as `EnemyStep.after` is the board after an action. */
    startedAfter?: RealmArenaBoard;
    steps: EnemyStep[];
    ended?: BattleEvent[];
    /** In fog, what each player was told of the End turn (§27.2): the centre it scored, and any warband going on watch in their sight. */
    endedTold?: Told;
}

/** Everything that happened in a warband's turn, in order. */
export const enemyEvents = (turn: EnemyTurn): BattleEvent[] => [...turn.started, ...turn.steps.flatMap(step => step.events), ...turn.ended ?? []];

/** Every warband turn an End turn played, in order: one, or in a block (§29.4) as many as were standing. */
export const enemyTurnsOf = (recap: Pick<NonNullable<IRealmArenaOutcome["recap"]>, "enemy" | "thenEnemy"> | undefined): EnemyTurn[] =>
    recap?.enemy ? [recap.enemy, ...recap.thenEnemy ?? []] : [];

/**
 * The warband turns a viewer has anything of, from `turns` (§27.2): an empty
 * turn — a nest-only warband's burn (§39.7) — that `said` tells them nothing
 * of is left out, so neither its place nor the count of turns tells a fogged
 * viewer it was taken. Every other turn is kept, as its end is told to all.
 */
export const toldTurns = (turns: readonly EnemyTurn[], said: (told: Told | undefined, events: readonly BattleEvent[]) => readonly BattleEvent[]): EnemyTurn[] =>
    turns.filter(turn => turn.steps.length > 0 || turn.ended !== undefined || said(turn.startedTold, turn.started).length > 0);

const ACTION_PHRASES: Readonly<Record<Action["kind"], string>> = {
    move: "moved",
    sneak: "sneaked",
    attack: "attacked",
    aimedShot: "took an aimed shot",
    hunker: "hunkered down",
    watch: "went on watch",
    shieldWall: "raised a shield wall",
    cleave: "cleaved",
    leap: "leapt",
    slashAndDash: "used Slash and Dash",
    bulwark: "used Bulwark",
    taunt: "used Taunt",
    shove: "used Shove",
    poisonArrow: "fired a Poison Arrow",
    bouncingArrow: "fired a Bouncing Arrow",
    splittingArrow: "fired a Splitting Arrow",
    shootDodge: "used Shoot + Dodge",
    iceBall: "cast Ice Ball",
    bile: "spat bile",
    hatch: "hatched a Skitterling",
    carapace: "used Carapace",
    thunder: "cast Thunder",
    focus: "used Focus",
    beckon: "used Beckon",
    blessing: "used Blessing",
    ward: "used Ward",
    runeRaise: "raised a fallen ally",
    fireball: "threw a fireball",
    dynamite: "threw dynamite",
    heal: "healed an ally",
    raise: "raised a fallen ally",
    throw: "threw an item",
    draught: "used a healing draught",
    shieldBash: "used Shield bash",
    demolish: "used Demolish",
    cripplingShot: "took a crippling shot",
    huntersMark: "used Hunter's mark",
    purify: "used Purify",
    rend: "used Rend",
    regrowth: "used Regrowth",
    burst: "used Burst",
};

/**
 * The action as `check` read it, and nothing else a request carried. `check`
 * has already refused anything malformed, so these are the fields it allowed.
 */
function cleanAction(action: Action): Action {
    switch (action.kind) {
        case "move":
        case "sneak": return { kind: action.kind, fighter: action.fighter, path: [...action.path] };
        case "attack":
        case "aimedShot":
        case "heal":
        case "raise":
        case "draught":
        case "shieldBash":
        case "cripplingShot":
        case "huntersMark":
        case "rend":
        case "shove":
        case "poisonArrow":
        case "bouncingArrow":
        case "thunder":
        case "beckon":
        case "ward":
        case "runeRaise":
        case "regrowth": return { kind: action.kind, fighter: action.fighter, target: action.target };
        case "hunker":
        case "watch":
        case "shieldWall":
        case "purify":
        case "slashAndDash":
        case "bulwark":
        case "taunt":
        case "focus":
        case "blessing":
        case "hatch":
        case "carapace":
        case "burst": return { kind: action.kind, fighter: action.fighter };
        case "shootDodge": return { kind: action.kind, fighter: action.fighter, target: action.target, path: [...action.path] };
        case "splittingArrow":
        case "cleave": return { kind: action.kind, fighter: action.fighter, targets: [...action.targets] };
        case "fireball":
        case "iceBall":
        case "bile":
        case "dynamite":
        case "throw":
        case "leap":
        case "demolish": return { kind: action.kind, fighter: action.fighter, at: action.at };
    }
}

/** What `applyAction` did: the action as it was checked, what happened, the battle before it, and in fog what each player was told of it. */
interface Applied {
    action: Action;
    events: BattleEvent[];
    before: BattleState;
    told?: Told;
}

/**
 * One action by one of `owner`'s characters, a player's or a warband's
 * (§29.8): checked, cleaned, taken with `roll`, and everything that follows
 * from it kept — the mastery tally, the cover it blasted, the points it
 * scored and its line in the log. Undefined when `check` refuses it, having
 * changed nothing. Whose turn it is, and undo, are the caller's.
 */
function applyAction(data: IRealmArenaGameData, owner: string, sent: unknown, roll: Roll): Applied | undefined {
    const gs = data.specificGameState;
    const before = battleOf(gs);
    if ("refused" in check(before, owner, sent)) return undefined;
    const action = cleanAction(sent as Action);
    const { fighters, events } = act(before, owner, action, roll);
    gs.fighters = tallied(fighters, action, events);
    const blasted = blastedIn(events);
    if (blasted.length > 0) gs.blasted = [...(gs.blasted ?? []), ...blasted];
    addScores(gs, events);
    const told = writeLine(data, events, (said, seen) => said.length === 0 ? undefined : lineBy(owner, narrate(said, before.fighters, owner, gs.coop, seen, gs), gs.coop, gs));
    noteBroken(data, events);
    noteSighting(gs, events);
    return { action, events, before, told };
}

/**
 * The start of `owner`'s turn, a player's or a warband's: fresh AP, and
 * burning, which can down a character (§20.2) — told in a line of its own
 * (§20.3). Returns what happened, and in fog what each player was told of it.
 */
function beginTurn(data: IRealmArenaGameData, owner: string): { events: BattleEvent[]; told?: Told } {
    const gs = data.specificGameState;
    const battle = battleOf(gs);
    const { fighters, events } = startTurn(battle, owner);
    gs.fighters = fighters;
    addScores(gs, events);
    const told = writeLine(data, events, (said, seen) => said.length === 0 ? undefined : { text: capitalise(narrate(said, battle.fighters, "", gs.coop, seen, gs)) });
    noteBroken(data, events);
    noteSighting(gs, events);
    return { events, told };
}

/**
 * The end of `owner`'s turn, a player's or a warband's (§29.8): every
 * character with AP enough goes on watch but those in `keepStill`, and the
 * centre scores. Returns what happened — or, for an empty turn (`emptyTurn`,
 * a warband of only burning nests) that did nothing at its end, undefined, and
 * says nothing.
 */
function applyEndTurn(data: IRealmArenaGameData, owner: string, keepStill: readonly number[]): BattleEvent[];
function applyEndTurn(data: IRealmArenaGameData, owner: string, keepStill: readonly number[], emptyTurn: boolean): BattleEvent[] | undefined;
function applyEndTurn(data: IRealmArenaGameData, owner: string, keepStill: readonly number[], emptyTurn = false): BattleEvent[] | undefined {
    const gs = data.specificGameState;
    const battle = battleOf(gs);
    const { fighters, events } = endTurn(battle, owner, gs.roundsPlayed + 1, keepStill);
    gs.fighters = fighters;
    addScores(gs, events);
    noteSighting(gs, events);
    // An empty turn (a warband of only burning nests, §39.7) has no end to tell, unless the end itself did something.
    if (emptyTurn && events.length === 0) return undefined;
    // Told to everyone, whatever they saw of it: that a turn ended is no secret.
    writeLine(data, events, (said, seen) => lineBy(owner, ["ended their turn", ...said.map(event => clause(event, battle.fighters, owner, gs.coop, seen, gs))].join("; "), gs.coop, gs));
    noteBroken(data, events);
    return events;
}

/** One action by one character (§17.2): a move, a sneak, an attack, an aimed shot, an ability, an item (§21), hunkering down, or going on watch. */
@serializable
export class RealmArenaAct implements IGameCommand {
    id: uuidString = uuidv4() as uuidString;
    timestamp: string = (new Date()).toISOString();
    gameId: uuidString = NIL_UUID as uuidString;
    senderId: string = "Unknown";
    senderUsername: string = "Unknown";
    action: Action | RallyAction = { kind: "hunker", fighter: -1 };
    /**
     * Every 1–100 roll the action used, in the order it used them — its own
     * shot, and each overwatch it set off (§17.2). Written by the first
     * `Execute`, read back by a replay; the command route strips it from a
     * request, so a client can never choose its own. Absent on an action that
     * rolled nothing, so the undo guard (docs/undo.md §6) sees it didn't.
     */
    recordedRolls?: number[];
    readonly className = "RealmArenaAct";
    // Only when it rolled nothing and hurt nobody — enforced in Execute
    // (`peaceful`, above).
    readonly undoable = true;

    myString() {
        if (isRallyAction(this.action)) return "chose how to rally";
        return (typeof this.action?.kind === "string" && Object.hasOwn(ACTION_PHRASES, this.action.kind)
            ? ACTION_PHRASES[this.action.kind as Action["kind"]] : undefined) ?? "acted";
    }

    async Execute(gameData: IGameData): Promise<ICommandOutcome> {
        const data = gameData as IRealmArenaGameData;
        const gs = data.specificGameState;
        if (!onTurn(data, this.senderId, "battle")) return INVALID;
        // The rally's choice (§39.4) is no action of a character: no roll, no tally, no undo.
        if (isRallyAction(this.action)) return this.executeRally(data);
        // A player owing a rally choice makes it before anything else (§39.4).
        if (owesRally(gs, this.senderId)) return INVALID;
        // Before the first mutation, pushed only if the action proves peaceful.
        const snapshot = UNDOABLE_KINDS.has(this.action?.kind as Action["kind"]) ? cloneRealmArenaState(gs) : null;

        const { roll, used } = recordedRolls(this.recordedRolls, () => randomInt(ROLL_SIDES) + 1);
        const applied = applyAction(data, this.senderId, this.action, roll);
        if (!applied) return INVALID;
        const { action, events, before } = applied;

        this.action = action;
        // Not even an empty list when nothing rolled: the undo guard reads any
        // `recorded…` key as randomness consumed (docs/undo.md §6).
        if (used.length > 0) this.recordedRolls = used;
        else delete this.recordedRolls;
        if (snapshot && peaceful(action, events, used) && !revealed(before, battleOf(gs), this.senderId)) commitUndo(gs, this, snapshot);
        else clearUndo(gs);
        markDirty(gameData);
        return { validMove: true, turnOver: false, events, recap: { told: applied.told } } as IRealmArenaOutcome;
    }

    /**
     * The sender's rally choice (§39.4), which only a player who owes one on
     * their own turn can make, and only one that would do something. It
     * changes what the board holds without a single event, rolls nothing, earns
     * no mastery and is never undone: it empties the undo stack.
     */
    private executeRally(data: IRealmArenaGameData): ICommandOutcome {
        const gs = data.specificGameState;
        if (!owesRally(gs, this.senderId)) return INVALID;
        const battle = battleOf(gs);
        if (rallyRefusal(battle, gs.seats, this.senderId, this.action) !== undefined) return INVALID;
        // Judged from the seat's own sight, placed in truth: a Reinforce with no room in truth is a Rally.
        const chosen = cleanRally(this.action as RallyAction);
        const crowded = crowdedOut(battle, gs.seats, this.senderId, chosen);
        const action: RallyAction = crowded ? { kind: "rally", choice: "rally" } : chosen;
        this.action = action;
        const downed = action.choice === "reinforce" ? battle.fighters.find(fighter => fighter.id === action.fighter) : undefined;
        gs.fighters = rallied(battle, gs.seats, this.senderId, action);
        forgiveRally(gs, this.senderId);
        const squad = `${possessive(userToken(this.senderId))} squad`;
        const text = crowded ? `${squad} rallies: there was no room to bring anyone back`
            : action.choice === "rally" ? `${squad} rallies`
            : action.choice === "resupply" ? `${squad} is resupplied`
            : action.choice === "mend" ? `${userToken(this.senderId)} mends the Shrine`
                : `${possessive(userToken(this.senderId))} ${rulesetOf(gs).CHARACTERS[downed!.character].name} rejoins the fight`;
        data.gameState.history.unshift({ text, actorId: this.senderId });
        noteSighting(gs);
        clearUndo(gs);
        markDirty(data);
        return { validMove: true, turnOver: false, events: [], recap: {} } as IRealmArenaOutcome;
    }
}

/**
 * Takes the sender's last action back (docs/undo.md): only one `RealmArenaAct`
 * pushed a snapshot for, and only while it is still the last command played.
 */
@serializable
export class RealmArenaUndo implements IGameCommand {
    id: uuidString = uuidv4() as uuidString;
    timestamp: string = (new Date()).toISOString();
    gameId: uuidString = NIL_UUID as uuidString;
    senderId: string = "Unknown";
    senderUsername: string = "Unknown";
    readonly className = "RealmArenaUndo";

    myString() { return "took back their last move"; }

    async Execute(gameData: IGameData): Promise<ICommandOutcome> {
        const data = gameData as IRealmArenaGameData;
        const gs = data.specificGameState;
        if (!onTurn(data, this.senderId, "battle")) return INVALID;

        // A snapshot is only good for the command directly behind it: refused
        // once anything else has run since it was pushed (docs/undo.md §4).
        const lastCommand = data.gameState.commandHistory.at(-1);
        if (!lastCommand || gs.undoAnchorId !== lastCommand.id) return INVALID;
        const entry = (gs.undoStack ?? []).at(-1);
        if (!entry || entry.by !== this.senderId) return INVALID;

        const undoStack = gs.undoStack.slice(0, -1);
        const { undoStack: _undoStack, undoAnchorId: _undoAnchorId, ...restored } = entry.state;
        Object.assign(gs, restored);
        // Every snapshot is cloned with the list, but nothing is left to rest on that.
        gs.blasted = restored.blasted ?? [];
        // A snapshot without the nest tallies had none, and a key it lacks wouldn't have been assigned: put back by hand, `undefined` and never `delete`, as `forgiveRally` clears (§39.7).
        gs.nestsDestroyed = restored.nestsDestroyed;
        gs.nestsSeenDestroyed = restored.nestsSeenDestroyed;
        gs.nestsCleared = restored.nestsCleared;
        gs.undoStack = undoStack;
        gs.undoAnchorId = this.id;

        // No `currentTurn` to put back: nothing undoable here ever ends a turn.
        // In fog, told to whoever was told the move it takes back, and nobody
        // else: to them, there was no move to take back (§27.2).
        const line = playerHistory(this.senderId, this.myString());
        const undone = data.gameState.history.find(entry => entry.commandId === lastCommand.id)?.perViewer;
        if (undone) line.perViewer = undone.map(({ userId }) => ({ userId, text: line.text }));
        data.gameState.history.unshift(line);
        markDirty(gameData);
        return { validMove: true, turnOver: false };
    }
}

/**
 * The end of a player's battle turn (§17.2): every character with AP enough
 * goes on watch, except those named to keep still, and the centre scores.
 * A timed-out turn sends this with nobody kept still (§4). In co-op, the
 * enemy's turn follows it (§29.4): as a `RealmArenaWarbandTurn` of its own,
 * the turn handed to the warband, since `ENEMY_TURN_COMMAND_VERSION`, and
 * inside it before.
 */
@serializable
export class RealmArenaEndTurn implements IGameCommand {
    id: uuidString = uuidv4() as uuidString;
    timestamp: string = (new Date()).toISOString();
    gameId: uuidString = NIL_UUID as uuidString;
    senderId: string = "Unknown";
    senderUsername: string = "Unknown";
    /** Ids of the player's characters to keep still rather than go on watch. */
    keepStill: number[] = [];
    /**
     * In co-op, the actions the warband whose turn followed took, in order
     * (§29.7): written by the first `Execute`, which asked the planner for
     * them, and read back by a replay, which never asks it. Absent outside
     * co-op. A `recorded…` field, so the command route strips it from a
     * request: no client chooses the enemy's moves.
     */
    recordedEnemyActions?: Action[];
    /**
     * The actions of the warbands' turns after the first, when they take their
     * turns in a block (`IRealmArenaCoop.teamBlocks`, §29.4), one list a turn.
     * Absent when one warband took a turn or none did.
     */
    recordedMoreEnemyActions?: Action[][];
    /** Every 1–100 roll the warband's turn used, in order, as `RealmArenaAct`'s are recorded. Absent when it rolled nothing. */
    recordedRolls?: number[];
    readonly className = "RealmArenaEndTurn";

    myString() { return "ended their turn"; }

    async Execute(gameData: IGameData): Promise<ICommandOutcome> {
        const data = gameData as IRealmArenaGameData;
        const gs = data.specificGameState;
        if (!onTurn(data, this.senderId, "battle") || owesRally(gs, this.senderId)) return INVALID;

        // Only the player's own standing characters, once each: anything else
        // a request named would change nothing, so it isn't kept either.
        const still = Array.isArray(this.keepStill) ? this.keepStill : [];
        this.keepStill = battleOf(gs).fighters
            .filter(fighter => fighter.owner === this.senderId && still.includes(fighter.id))
            .map(fighter => fighter.id);

        const events = applyEndTurn(data, this.senderId, this.keepStill);
        // What each player was told of it, read from the battle as it left it,
        // before the warband's turn that follows changes it (§29.9).
        const told = gs.coop ? toldByViewer(data, events) : undefined;
        // From ENEMY_TURN_COMMAND_VERSION the warbands' turns are commands of
        // their own (`RealmArenaWarbandTurn`): this only hands the turn to the
        // first that's due, and records nothing of theirs. Before it, they're
        // played in here, as a replay of an older End turn still plays them.
        const inline = !gs.coop || commandVersion(this) < ENEMY_TURN_COMMAND_VERSION;
        const { roll, used } = recordedRolls(inline ? this.recordedRolls : undefined, () => randomInt(ROLL_SIDES) + 1);
        const recorded = this.recordedEnemyActions ? [this.recordedEnemyActions, ...Array.isArray(this.recordedMoreEnemyActions) ? this.recordedMoreEnemyActions : []] : undefined;
        const { enemy: turns, started, startedTold } = handOff(data, this.senderId, { recorded: inline ? recorded : undefined, roll }, commandVersion(this), !inline);
        const [enemy, ...thenEnemy] = turns;
        // Always a list in co-op, an empty one when no warband took a turn,
        // so a replay that comes to one never asks the planner.
        if (gs.coop && inline) this.recordedEnemyActions = enemy?.steps.map(step => step.action) ?? [];
        else delete this.recordedEnemyActions;
        if (inline && thenEnemy.length > 0) this.recordedMoreEnemyActions = thenEnemy.map(turn => turn.steps.map(step => step.action));
        else delete this.recordedMoreEnemyActions;
        if (used.length > 0) this.recordedRolls = used;
        else delete this.recordedRolls;
        // Here as well as in CheckEndTurn, which a solo battle never reaches
        // (§30.6): an undo across the warband's turn would undo the warband's turn.
        clearUndo(gs);
        markDirty(gameData);
        return {
            ...turnEnded(gs),
            // A turn handed to a warband is handed on, even by a team of one.
            ...gs.warbandDue ? { turnOver: true } : {},
            events: [...events, ...turns.flatMap(enemyEvents), ...started],
            recap: { ...enemyRecap(turns, started, startedTold), told },
        } as IRealmArenaOutcome;
    }
}

/**
 * The command version from which every warband's turn in co-op is a command of
 * its own (docs/games/realm-arena-hold-out.md §3): a `RealmArenaWarbandTurn`,
 * which the server plays once the End turn before it is saved, rather than
 * inside the player's End turn. An End turn played before it holds its
 * warbands' turns, recorded on it, and replays them as it always did. Never
 * moves once shipped.
 */
export const ENEMY_TURN_COMMAND_VERSION = 13;

/**
 * One warband's turn in co-op (docs/games/realm-arena-hold-out.md §3.2), the
 * computer's own command: built and stamped by the server once the turn is a
 * warband's (`currentTurn` is `ENEMY_TURN_SEAT`), as `PlayerDropped` is,
 * and recorded in the command history like any move. Never sent by a client:
 * it is in no game's list of commands (`gameCommands.ts`), and no player holds
 * the computer's seat.
 *
 * It plays the warband's turn (`warbandTurn`) — with, outside a block, the
 * empty turns of any warband with only burning nests the rotation passed over
 * (`warbandTurns`) — then hands the turn on: to the next warband of a block, or
 * on round the table from the seat the End turn before it handed off from
 * (`warbandDue.from`), as that End turn would have, landing a wave on the way.
 *
 * Its outcome is shaped as an End turn's: `events`, and `recap` holding the
 * warband's turn and what happened as the next turn began, so the recap, a
 * review's parts and the battle record read it as they read the warband's turn
 * inside an older End turn.
 */
@serializable
export class RealmArenaWarbandTurn implements IGameCommand {
    id: uuidString = uuidv4() as uuidString;
    timestamp: string = (new Date()).toISOString();
    gameId: uuidString = NIL_UUID as uuidString;
    /** `ENEMY_TURN_SEAT`, which holds the turn while a warband's is due; which warband's it is stays in `warbandDue`. */
    senderId: string = "Unknown";
    senderUsername: string = "Unknown";
    version?: number;
    /**
     * The actions the warband took, in order (§29.7): written by the first
     * `Execute`, which asked the planner for them, and read back by a replay,
     * which never asks it. Always a list, an empty one when it took none.
     */
    recordedActions?: Action[];
    /** Every 1–100 roll the warband's turn used, in order. Absent when it rolled nothing. */
    recordedRolls?: number[];
    readonly className = "RealmArenaWarbandTurn";

    // The log's own lines name the enemy as it's known; this is only what a review's dock says, after "The enemy".
    myString() { return "took its turn"; }

    async Execute(gameData: IGameData): Promise<ICommandOutcome> {
        const data = gameData as IRealmArenaGameData;
        const gs = data.specificGameState;
        const due = gs.warbandDue;
        if (data.complete || gs.phase !== "battle" || !due || data.currentTurn !== this.senderId || this.senderId !== ENEMY_TURN_SEAT) return INVALID;

        const { roll, used } = recordedRolls(this.recordedRolls, () => randomInt(ROLL_SIDES) + 1);
        const moves = { recorded: Array.isArray(this.recordedActions) ? this.recordedActions : undefined, roll };
        const blocks = gs.coop?.teamBlocks === true;
        const turns = blocks ? [warbandTurn(data, moves, due.warband)] : warbandTurns(data, moves, due.warband);
        this.recordedActions = turns[0]?.steps.map(step => step.action) ?? [];
        if (used.length > 0) this.recordedRolls = used;
        else delete this.recordedRolls;

        // The next warband of a block, if one is still to play; otherwise the
        // hand-off carries on round the table, which may come round to a block
        // again (`handOff`, which sets `warbandDue` itself then).
        gs.warbandDue = undefined;
        const nextInBlock = blocks && !battleIsOver(gs) ? blockFrom(data, due.warband + 1, roll, turns) : undefined;
        let started: BattleEvent[] = [];
        let startedTold: Told | undefined;
        if (nextInBlock !== undefined) gs.warbandDue = { warband: nextInBlock, from: due.from };
        else {
            const rest = handOff(data, due.from, { recorded: undefined, roll }, commandVersion(this), true, true);
            turns.push(...rest.enemy);
            ({ started, startedTold } = rest);
        }
        // CheckEndTurn walks on from the seat the hand-off began at, as it
        // does after a player's End turn, unless the turn stays the computer's.
        if (!gs.warbandDue) data.currentTurn = due.from;
        clearUndo(gs);
        markDirty(gameData);
        return {
            validMove: true,
            turnOver: true,
            timerRestarts: true,
            events: [...turns.flatMap(enemyEvents), ...started],
            recap: enemyRecap(turns, started, startedTold),
        } as IRealmArenaOutcome;
    }
}

/** A hand-off's parts for the recap (§29.9): the warbands' turns it played, and what happened as the next turn began. */
const enemyRecap = (turns: readonly EnemyTurn[], started: BattleEvent[], startedTold: Told | undefined): NonNullable<IRealmArenaOutcome["recap"]> => {
    const [enemy, ...thenEnemy] = turns;
    return { enemy, ...thenEnemy.length > 0 ? { thenEnemy } : {}, started, startedTold };
};

/** Where a warband's actions come from (§29.8): the ones an End turn recorded, on a replay, or the planner's, live. */
interface WarbandMoves {
    /** The actions each warband turn of this End turn took, in order, on a replay; undefined live. */
    recorded: readonly (readonly unknown[])[] | undefined;
    roll: Roll;
}

/**
 * How long a warband may plan for in one turn before it stops where it is
 * (§29.7). Two seconds while its turn ran inside a player's request; ten since
 * it is a command of its own, played once the player's request has returned
 * (docs/games/realm-arena-hold-out.md §3.2). A planned turn takes a quarter of
 * a second; this is a guard, not a budget. The server's runner leaves each
 * turn this much and more (`playComputerTurns`).
 */
export const WARBAND_DEADLINE_MS = 10_000;

/**
 * Whether warband `k` has a turn to fight: someone standing — or, where nests
 * produce the enemy (realm-arena-hold-out.md §5.1), a nest standing to produce
 * them, so a warband of nests alone still takes its turn and spawns.
 */
const warbandFights = (gs: IRealmArenaSpecificGameState, k: number): boolean =>
    squadsStanding(battleOf(gs), [warbandOwner(k)]).length > 0 || (nestsProduce(gs.coop?.mission, gs) && standingNestsOf(gs, warbandOwner(k)).length > 0);
/** Whether warband `k` has only nests left, one of them burning or poisoned (§39.7): an empty turn to take, so the damage lands. */
const nestsBurning = (gs: IRealmArenaSpecificGameState, k: number): boolean => !warbandFights(gs, k) && structureBurning(battleOf(gs), warbandOwner(k));

/**
 * The warbands' turns in co-op (§29.4) straight after a player's, when they
 * don't take theirs in a block: the first, from `coop.nextWarband` on round,
 * with someone standing takes its turn (`warbandTurn`).
 *
 * A warband with only nests left, one of them burning or poisoned (§39.7),
 * takes an empty turn so the damage lands: each the rotation passed over on
 * its way, after the turn that was played, so a burning nest never takes the
 * turn of a warband that has someone standing, nor leaves out the "ended
 * their turn" line that turn writes (which, in fog, would say a nest is
 * burning). With no warband standing, the next with a burning nest takes its
 * turn alone. Empty in a free-for-all, and when there's no warband to play.
 */
function warbandTurns(data: IRealmArenaGameData, moves: { recorded: readonly unknown[] | undefined; roll: Roll }, k = warbandDue(data.specificGameState)): EnemyTurn[] {
    const gs = data.specificGameState;
    const coop = gs.coop;
    if (!coop || k === undefined) return [];
    const count = gs.seats.length;
    const rotation = rotationOf(gs);
    gs.coop = { ...coop, nextWarband: (k + 1) % count };
    const turns = [warbandTurn(data, moves, k)];
    for (const one of rotation.slice(0, rotation.indexOf(k))) {
        if (!battleIsOver(gs) && nestsBurning(gs, one)) turns.push(warbandTurn(data, { recorded: [], roll: moves.roll }, one));
    }
    return turns;
}

/** The warbands in the order their turns come round, from `coop.nextWarband` (§29.4). */
const rotationOf = (gs: IRealmArenaSpecificGameState): number[] =>
    Array.from({ length: gs.seats.length }, (_, step) => ((gs.coop?.nextWarband ?? 0) + step) % gs.seats.length);

/**
 * The warband whose turn follows a player's, when they don't take theirs in a
 * block (§29.4): the first round the rotation with someone standing, else the
 * first with only a burning nest (§39.7). Undefined outside co-op, and when
 * no warband has a turn to take.
 */
function warbandDue(gs: IRealmArenaSpecificGameState): number | undefined {
    if (!gs.coop) return undefined;
    const rotation = rotationOf(gs);
    return rotation.find(one => warbandFights(gs, one)) ?? rotation.find(one => nestsBurning(gs, one));
}

/** The first warband from `k` on that takes a turn in a block (`warbandBlock`): someone standing, or a burning nest. */
function blockWarband(gs: IRealmArenaSpecificGameState, k = 0): number | undefined {
    for (let one = k; one < gs.seats.length; one++) if (warbandFights(gs, one) || nestsBurning(gs, one)) return one;
    return undefined;
}

/**
 * The next warband from `k` on in a block with someone standing, to be made
 * due — playing, on the way, the empty turn of each with only a burning nest
 * (§39.7) into `turns`, since it needs no planning and must never hold the
 * turn (`handOff`). Undefined once none is left, or the battle is over.
 */
function blockFrom(data: IRealmArenaGameData, k: number, roll: Roll, turns: EnemyTurn[]): number | undefined {
    const gs = data.specificGameState;
    for (let one = blockWarband(gs, k); one !== undefined && !battleIsOver(gs); one = blockWarband(gs, one + 1)) {
        if (warbandFights(gs, one)) return one;
        turns.push(warbandTurn(data, { recorded: [], roll }, one));
    }
    return undefined;
}

/**
 * One action of a warband's turn, as `next` picks it — the next recorded one
 * on a replay, or the planner's from its side's view live — applied. Undefined when there
 * is none, or when it fails. The planner, and any rule an action it chose
 * trips over, can't fail the player's End turn — or wedge the turn timer's,
 * which runs it on every sweep — so a failure is logged and ends the step
 * there. `applyAction` changes nothing until the action has been worked out,
 * so the battle stands as the last one left it.
 */
function warbandStep(data: IRealmArenaGameData, owner: string, next: () => unknown, roll: Roll): Applied | undefined {
    try {
        const action = next();
        if (action === undefined) return undefined;
        const applied = applyAction(data, owner, action, roll);
        if (!applied) console.warn(`Realm Arena game ${data.gameId}: ${owner}'s ${(action as Partial<Action>)?.kind} was refused, so its turn ends here`);
        return applied;
    } catch (error) {
        console.error(`Realm Arena game ${data.gameId}: ${owner}'s turn threw, so it ends here`, error);
        return undefined;
    }
}

/**
 * Warband `k`'s turn (§29.4). It begins as a player's does (`startTurn`),
 * then it takes one action at a time through `applyAction` — the next
 * recorded one on a replay, otherwise the planner's choice from its side's
 * view — until there's none, or the battle is over, and ends as a player's
 * does, everyone with AP enough on watch.
 *
 * Live, a turn is capped at four actions a character and at a deadline, and
 * an action `check` refuses or a planner that throws ends it there, logged
 * (§29.7): what it did before is kept and recorded, so a replay matches.
 *
 * A warband with only nests standing (`nestsBurning`) takes an empty turn: no
 * character to plan for, so the step loop breaks at once (its cap is 0, and a
 * replay's recorded list is empty), what burning does to its nests is told as
 * it is for any turn, and its end, which does nothing, isn't.
 */
function warbandTurn(data: IRealmArenaGameData, moves: { recorded: readonly unknown[] | undefined; roll: Roll }, k: number): EnemyTurn {
    const gs = data.specificGameState;
    const owner = warbandOwner(k);
    const nestsOnly = !warbandFights(gs, k);
    const { events: started, told: startedTold } = beginTurn(data, owner);
    const over = () => battleIsOver(gs);
    // Its nests produce as its turn begins (realm-arena-hold-out.md §5.1): what they spawn acts from its next turn.
    if (!over()) spawn(gs, owner);
    const turn: EnemyTurn = { owner, started, startedTold, startedAfter: boardOf(gs), steps: [] };
    if (over()) return turn;

    const cap = battleOf(gs).fighters.filter(fighter => fighter.owner === owner && isCombatant(fighter, gs)).reduce((sum, fighter) => sum + actionPointsOf(fighter, gs), 0);
    const deadline = Date.now() + WARBAND_DEADLINE_MS;
    const memo = turnMemo();
    // Live, a warband with minions plays their swarm step before the planner's
    // characters (§4.5). Its actions are steps like the planner's, in the same
    // list, so a replay plays them back from `moves.recorded` and never asks.
    let swarming = !moves.recorded && battleOf(gs).fighters.some(fighter => fighter.owner === owner && isCombatant(fighter, gs) && isMinion(fighter, gs)) ? swarmMemo() : undefined;
    const hunt = gs.coop?.mission === "holdOut" ? gs.sightings?.[owner] ?? [] : undefined;
    const plan = () => {
        const view = viewOf(battleOf(gs), owner);
        return swarming ? swarmAction(view, owner, hunt, swarming) : nextAction(view, owner, gs.roundsPlayed + 1, hunt, memo);
    };
    while (!over()) {
        const step = turn.steps.length;
        if (!moves.recorded && (step === cap || Date.now() > deadline)) break;
        const recorded = moves.recorded;
        const applied = warbandStep(data, owner, recorded ? () => recorded[step] : plan, moves.roll);
        if (applied) turn.steps.push({ action: applied.action, events: applied.events, told: applied.told, after: boardOf(gs) });
        // With nothing more to do, or a step that failed, the swarm step is over and the planner's turn begins; the planner's ends the turn.
        else if (swarming) swarming = undefined;
        else break;
    }
    if (!over()) {
        const ended = applyEndTurn(data, owner, [], nestsOnly);
        if (ended) {
            turn.ended = ended;
            turn.endedTold = toldByViewer(data, ended);
        }
    }
    return turn;
}

/**
 * Every warband still standing, one turn each in order, as a block (§29.4,
 * `IRealmArenaCoop.teamBlocks`): it stops where a turn leaves the battle over.
 * A replay's turns come from `moves.recorded`, in the order they were played.
 */
function warbandBlock(data: IRealmArenaGameData, moves: WarbandMoves): EnemyTurn[] {
    const gs = data.specificGameState;
    const turns: EnemyTurn[] = [];
    for (let k = blockWarband(gs); k !== undefined && !battleIsOver(gs); k = blockWarband(gs, k + 1)) {
        turns.push(warbandTurn(data, { recorded: moves.recorded && (moves.recorded[turns.length] ?? []), roll: moves.roll }, k));
    }
    return turns;
}

/**
 * The warband turn after `from`'s, outside a block, into `enemy`: played here,
 * or — `deferred`, for a warband with someone standing — made due, which is
 * true, and the hand-off stops there for the warband's own command.
 */
function warbandAfter(data: IRealmArenaGameData, from: string, moves: WarbandMoves, deferred: boolean, enemy: EnemyTurn[]): boolean {
    const gs = data.specificGameState;
    const k = deferred ? warbandDue(gs) : undefined;
    if (k !== undefined && warbandFights(gs, k)) {
        gs.warbandDue = { warband: k, from };
        return true;
    }
    // Played here: live, a nest-only warband's empty turn needs no planning.
    enemy.push(...warbandTurns(data, { recorded: deferred ? [] : moves.recorded?.[0], roll: moves.roll }));
    return false;
}

/**
 * The warbands' block after the last player to go (`seat`), into `enemy`:
 * played whole, or — `deferred` — up to the first warband with someone
 * standing, which is made due: true, and the hand-off stops there.
 */
function blockAfter(data: IRealmArenaGameData, seat: string, moves: WarbandMoves, deferred: boolean, enemy: EnemyTurn[]): boolean {
    if (!deferred) {
        enemy.push(...warbandBlock(data, moves));
        return false;
    }
    const k = blockFrom(data, 0, moves.roll, enemy);
    if (k === undefined) return false;
    data.specificGameState.warbandDue = { warband: k, from: seat };
    return true;
}

/**
 * The round turning over as the turn passes back round the table (§13.8): the
 * nests produce and the Shrine's burning ticks, where nests produce the enemy
 * (realm-arena-hold-out.md §5), or else a wave lands. `begin` begins a turn.
 */
function turnRound(data: IRealmArenaGameData, version: number, begin: (owner: string) => void) {
    const gs = data.specificGameState;
    gs.roundsPlayed += 1;
    if (!nestsProduce(gs.coop?.mission, gs)) return landWave(data, version);
    if (!battleIsOver(gs)) beginRound(data);
    // The Shrine has no turn of its own: what burns it ticks as each round begins (realm-arena-hold-out.md §5.2).
    if (shrineOf(gs) && !battleIsOver(gs)) begin(SHRINE_OWNER);
}

/**
 * The hand-off after `from` ends their turn: in co-op, the next warband takes
 * its turn (§29.4) — or, when they take their turns in a block, every warband
 * does once the last player has gone, before the round turns over — then the turn passes to the next seat still playing, which
 * ends the round if it passes back round the table (§13.8), and that seat's
 * turn begins (`startTurn`) — unless the battle is over by then. What burning
 * does as a turn begins is written to the log in a line of its own (§20.3).
 *
 * Burning can wipe out a squad at the start of its own turn. Then the turn
 * passes on again, as it would have past that seat in the first place (B2),
 * and stops where that leaves the battle over. CheckEndTurn hands the turn to
 * the same seat this stops at: `nextSeat` steps past a squad wiped out.
 *
 * `deferred` (an End turn from `ENEMY_TURN_COMMAND_VERSION` on, and every
 * `RealmArenaWarbandTurn`), a warband's turn isn't played but made due
 * (`warbandDue`), and the hand-off stops there: the warband's own command plays
 * it and carries the hand-off on, `resumed`, from where it stopped — past the
 * warband turn outside a block, and past the block's end within one. Only a
 * warband with someone standing is made due: the empty turn of one with only a
 * burning nest (§39.7) is played where it falls, as before, so the turn never
 * goes to it — which in fog would tell everyone a nest stands and burns.
 *
 * Returns the warband's turn, and everything that happened as the next
 * player's turn began.
 */
function handOff(data: IRealmArenaGameData, from: string, moves: WarbandMoves, version: number, deferred: boolean, resumed = false): { enemy: EnemyTurn[]; started: BattleEvent[]; startedTold?: Told } {
    const gs = data.specificGameState;
    const order = data.gameState.turnOrder;
    const blocks = gs.coop?.teamBlocks === true;
    const enemy: EnemyTurn[] = [];
    if (!resumed && !blocks && !battleIsOver(gs) && warbandAfter(data, from, moves, deferred, enemy)) return { enemy, started: [] };
    const started: BattleEvent[] = [];
    // In fog, what each player was told of it all, line by line (§27.2).
    const startedTold: Told | undefined = gs.fog ? Object.fromEntries(order.map(viewer => [viewer, []])) : undefined;
    // A turn beginning, kept for the recap with what each player was told of it.
    const begin = (owner: string) => {
        const { events, told } = beginTurn(data, owner);
        started.push(...events);
        for (const viewer of order) startedTold?.[viewer].push(...told?.[viewer] ?? []);
    };
    // A block that has just been played, its last turn the one that resumed this.
    let blockPlayed = resumed && blocks;
    for (let seat = from; ;) {
        let next = nextSeat(data, seat);
        const wraps = () => order.indexOf(next) <= order.indexOf(seat);
        // The block follows the last player to go, whether that player ended
        // their turn or was burned out at the start of it, and the next seat
        // is then worked out again: a warband may have wiped a squad out.
        if (blocks && wraps() && !battleIsOver(gs) && !blockPlayed) {
            if (blockAfter(data, seat, moves, deferred, enemy)) return { enemy, started, startedTold };
            next = nextSeat(data, seat);
        }
        blockPlayed = false;
        if (wraps()) {
            turnRound(data, version, begin);
            // A wave that left a wiped-out squad a choice to make gives it its turn back (§39.4).
            if (gs.rallyOwed) next = nextSeat(data, seat);
        }
        if (battleIsOver(gs)) return { enemy, started, startedTold };

        begin(next);
        if (battleIsOver(gs) || takesTurn(gs, battleOf(gs), next)) return { enemy, started, startedTold };
        seat = next;
    }
}

// The warbands' turns in co-op (docs/games/realm-arena-hold-out.md §3.2): once
// an End turn has handed the turn to a warband (`warbandDue`), the server plays
// it as a command of its own, then the next, until the turn reaches a player.
registerComputerTurnAdapter({
    className: "RealmArenaGameType",
    buildCommand(gameData) {
        const data = gameData as IRealmArenaGameData;
        const due = data.specificGameState.warbandDue;
        if (!due || data.currentTurn !== ENEMY_TURN_SEAT) return null;
        const command = new RealmArenaWarbandTurn();
        command.gameId = data.gameId as uuidString;
        command.senderId = data.currentTurn;
        // What a review's dock names it by: never its faction, which a random enemy keeps hidden (§29.3).
        command.senderUsername = capitalise(UNKNOWN_ENEMY);
        return command;
    },
});

// Free-for-all (docs/games/realm-arena.md §17.4 B2): a player who stops
// turning up has their squad leave the battlefield, and their score stands
// (§4). Their characters are taken off rather than downed, so nobody scores a
// knock-out for them and nobody can raise them, and none of them is left on
// watch; the rotation steps past the seat (`nextSeat`). Nor does the player
// score an assist for a character their squad hurt before it left (§13.7). A duel isn't carried
// on: two seats is `minPlayers`, so dropping one of them abandons the game, as
// it always has.
//
// The undo stack goes too: its snapshots are whole states from before the
// drop, and restoring one would put the squad back.
//
// Only in the battle. A muster is one turn each, so nobody can miss three in
// a row before it's over, and a seat missing from the muster's seat order
// would leave it waiting on them.
registerPlayerDropoutAdapter({
    className: "RealmArenaGameType",
    minPlayers: 2,
    canDrop(gameData) {
        return (gameData as IRealmArenaGameData).specificGameState.phase === "battle";
    },
    dropPlayer(gameData, userId) {
        const gs = (gameData as IRealmArenaGameData).specificGameState;
        gs.fighters = (gs.fighters ?? []).map(storedFighter).filter(fighter => fighter.owner !== userId);
        for (const fighter of gs.fighters) {
            if (!fighter.woundedBy) continue;
            fighter.woundedBy = fighter.woundedBy.filter(owner => owner !== userId);
            if (fighter.woundedBy.length === 0) delete fighter.woundedBy;
        }
        // A player who has left owes no rally choice (§39.4).
        forgiveRally(gs, userId);
        clearUndo(gs);
    },
});
