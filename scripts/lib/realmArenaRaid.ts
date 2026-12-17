// The harness team's raid policy (docs/games/realm-arena-hold-out.md §7): at
// rules where nests produce the Brood, a Hold Out is won early by breaking
// every nest, and the team's planner never walks to one (`realm-arena.md`
// §39.7), so left alone every battle ends at the round cap. Each turn, then, a
// player's two fastest characters raid the nearest standing nest of a warband
// that hasn't lost one yet, a step at a time and then with attacks (`--raid
// <n>` sends another number). The planner plays the rest as guards by the
// Shrine (`guardedView`), and the raiders too once every warband has lost a
// nest. It is scripted and deliberately plain: a floor for what a team that
// raids does, until the planner gets an objective of its own.

import { ruleValuesOf } from "../../src/games/RealmArena/rulesets";
import {
    CENTRE, canAct, fighterById, isStanding, isStructure, movementOf, moveRules, nestsProduce, shrineOf, viewOf, warbandNests, weaponReaches,
    type BattleState, type Fighter,
} from "../../src/games/RealmArena/rules";
import { actBy, battleOf, play } from "../../src/games/RealmArena/testFixtures";
import { distance } from "../../src/utils/games/battlefield/terrain";
import { pathTo, reachFrom } from "../../src/utils/games/battlefield/pathfinding";
import type { Battlefield, Square } from "../../src/utils/games/battlefield/terrain";
import type { BalanceScenario } from "./realmArenaBalance";

/** How near the Shrine a guard is drawn to stand, in squares. */
const GUARD_RADIUS = 2;

/** How many of each player's characters raid unless `--raid` names another number. */
export const DEFAULT_RAIDERS = 2;

/** Whether the raid policy applies to a scenario: a Hold Out whose nests produce the enemy (§5.1), unless `--raid off`. */
export function raids(scenario: Pick<BalanceScenario, "mission" | "rules" | "raid">): boolean {
    return scenario.raid !== "off" && nestsProduce(scenario.mission, { rulesVersion: scenario.rules });
}

/**
 * The player's raiders: the `count` fastest characters of their squad (two
 * unless `--raid` says otherwise), ties to the lower id, standing or not. The same two all battle long, so a fallen raider
 * isn't replaced and one the rally brings back raids again: re-picked from who
 * stands, the guards would follow the raiders out one by one and leave the
 * Shrine to the Brood.
 */
export function raidersOf(battle: BattleState, player: string, count = DEFAULT_RAIDERS): Fighter[] {
    return battle.fighters
        .filter(fighter => fighter.owner === player && !isStructure(fighter, battle))
        .sort((a, b) => movementOf(b, battle) - movementOf(a, battle) || a.id - b.id)
        .slice(0, count);
}

/**
 * Plays one raider's turn: attack a nest it reaches while it has the AP, else
 * walk towards the cheapest square it could fire on one from, an AP's worth at
 * a time so the AP for the attack is still in hand when it arrives. Stops when
 * it can do no more, or a move is refused.
 */
async function raid(game: Parameters<typeof play>[0], player: string, id: number): Promise<void> {
    const { ATTACK_AP } = ruleValuesOf(battleOf(game));
    // Each pass spends at least an AP or stops, so the AP it began with bounds the loop.
    const budget = fighterById(battleOf(game), id)?.ap ?? 0;
    for (let pass = 0; pass <= budget && !game.complete; pass++) {
        const view = viewOf(battleOf(game), player);
        const fighter = fighterById(view, id);
        if (!fighter || !isStanding(fighter) || !canAct(fighter, view)) return;
        const nests = raidTargets(view);
        if (nests.length === 0) return;

        const inReach = nests.filter(nest => weaponReaches(view, fighter, nest.square));
        if (inReach.length > 0) {
            if (fighter.ap < ATTACK_AP) return;
            const [target] = inReach.sort((a, b) => a.hp - b.hp || a.id - b.id);
            if (!(await play(game, actBy(player, { kind: "attack", fighter: id, target: target.id }))).outcome.validMove) return;
            continue;
        }

        const taken = new Set(view.fighters.filter(isStanding).map(one => one.square));
        const reach = reachFrom(view.field, fighter.square, Infinity, moveRules(view, fighter));
        let goal: Square | undefined;
        reach.costs.forEach((cost, square) => {
            if (cost === Infinity || square === fighter.square || taken.has(square) || !view.field.tiles[square].terrain.standable) return;
            if (goal !== undefined && cost >= reach.costs[goal]) return;
            // Its weapon fired from there, as if it already stood on it.
            if (nests.some(nest => weaponReaches(view, { ...fighter, square }, nest.square))) goal = square;
        });
        const path = goal === undefined ? undefined : pathTo(reach, goal);
        if (!path) return;
        // The furthest square on the way that one AP buys and the raider may stop on.
        const allowance = movementOf(fighter, view);
        let stop = 0;
        path.squares.forEach((square, k) => {
            if (k > 0 && reach.costs[square] <= allowance && !taken.has(square)) stop = k;
        });
        if (stop === 0 || !(await play(game, actBy(player, { kind: "move", fighter: id, path: path.squares.slice(0, stop + 1) }))).outcome.validMove) return;
    }
}

/**
 * The nests a raider goes for: the standing nests of every warband that hasn't
 * lost one yet, since a nest down in every warband earns Struck the Brood (§6).
 * Once each has lost one, none: the raiders come home and the planner plays
 * them as guards.
 */
export function raidTargets(view: BattleState): Fighter[] {
    const nests = warbandNests(view.fighters, view);
    const struck = new Set(nests.filter(nest => !isStanding(nest)).map(nest => nest.owner));
    return nests.filter(nest => isStanding(nest) && !struck.has(nest.owner));
}

/** Plays the turn's raid: each of the player's `count` raiders in turn, the faster first. */
export async function raidTurn(game: Parameters<typeof play>[0], player: string, count = DEFAULT_RAIDERS): Promise<void> {
    for (const raider of raidersOf(battleOf(game), player, count)) {
        if (game.complete) return;
        // A fallen raider stays down rather than handing the raid to a guard; `raid` passes it over.
        await raid(game, player, raider.id);
    }
}

/** Patched fields by the field they came from, then by the Shrine's square: one object each, so the planner's caches (keyed by field) keep hitting. */
const GUARDED_FIELDS = new WeakMap<Battlefield, Map<Square, Battlefield>>();

/**
 * The view the team's planner is handed while the team raids: the same battle
 * with the centre objective moved to the Shrine and the standable squares
 * within `GUARD_RADIUS` of it. The planner heads for the centre, so its pull
 * becomes "stay by the Shrine": the guard, without touching `ai.ts`. The
 * points it weighs (`centrePoints`) read the same area, which only rewards
 * keeping enemies off the Shrine. Unchanged once the Shrine has fallen.
 */
export function guardedView(view: BattleState): BattleState {
    const shrine = shrineOf(view);
    if (!shrine || !isStanding(shrine)) return view;
    const { field } = view;
    const byShrine = GUARDED_FIELDS.get(field) ?? new Map<Square, Battlefield>();
    GUARDED_FIELDS.set(field, byShrine);
    let guarded = byShrine.get(shrine.square);
    if (!guarded) {
        const area = field.tiles.flatMap((tile, square) => tile.terrain.standable && distance(field, square, shrine.square) <= GUARD_RADIUS ? [square] : []);
        guarded = { ...field, objectives: { ...field.objectives, [CENTRE]: area } };
        byShrine.set(shrine.square, guarded);
    }
    return { ...view, field: guarded };
}
