import { afterEach, describe, expect, it } from "vitest";
import { isStanding, movementOf, shrineOf, viewOf, warbandNests, weaponReaches, CENTRE, type BattleState, type Fighter } from "../../src/games/RealmArena/rules";
import { battleOf, makeGame, musterAll } from "../../src/games/RealmArena/testFixtures";
import { distance } from "../../src/utils/games/battlefield/terrain";
import { scenarioKey, seedRolls, settingsOf, simulateBattle, type BalanceScenario } from "./realmArenaBalance";
import { guardedView, raids, raidersOf, raidTargets, raidTurn } from "./realmArenaRaid";

// The harness team's raid policy (hold-out.md §7): who raids, how a raider
// walks and strikes, and the view that turns the rest into the Shrine's guard.

const SOLO: BalanceScenario = { players: 1, team: "realm", enemy: "swarm", mission: "holdOut", map: "sackedFort", difficulty: "normal", size: "normal", fog: false, rules: 13 };

async function soloGame() {
    seedRolls(1);
    const game = makeGame(["p1"], {}, settingsOf(SOLO));
    await musterAll(game);
    return game;
}

/** How far `fighter` stands from the nearest standing nest, as the crow flies: the nest's own square can't be walked to. */
function nestDistance(battle: BattleState, fighter: Fighter): number {
    return Math.min(...warbandNests(battle.fighters, battle).filter(isStanding).map(nest => distance(battle.field, fighter.square, nest.square)));
}

afterEach(() => seedRolls(1));

describe("the raid policy", () => {
    it("applies to Hold Out under rules whose nests produce the enemy, unless switched off", () => {
        expect(raids(SOLO)).toBe(true);
        expect(raids({ ...SOLO, raid: "off" })).toBe(false);
        expect(raids({ ...SOLO, rules: 12 })).toBe(false);
        expect(raids({ ...SOLO, mission: "holdTheCentre" })).toBe(false);
    });

    it("names only a raid that is off or sends another number", () => {
        expect(scenarioKey({ ...SOLO, raid: "off" })).toBe(`${scenarioKey(SOLO)}, no raid`);
        expect(scenarioKey({ ...SOLO, raid: 1 })).toBe(`${scenarioKey(SOLO)}, 1 raider each`);
        expect(scenarioKey({ ...SOLO, raid: 0 })).toBe(`${scenarioKey(SOLO)}, 0 raiders each`);
        expect(scenarioKey(SOLO)).not.toContain("raid");
    });

    it("picks the two fastest characters, ties to the lower id", async () => {
        const game = await soloGame();
        const battle = battleOf(game);
        const mine = battle.fighters.filter(fighter => fighter.owner === "p1");
        const raiders = raidersOf(battle, "p1");
        expect(raiders).toHaveLength(2);
        const slowest = Math.min(...raiders.map(fighter => movementOf(fighter, battle)));
        for (const fighter of mine) {
            if (!raiders.includes(fighter)) expect(movementOf(fighter, battle)).toBeLessThanOrEqual(slowest);
        }
        // A fallen raider isn't replaced: the guards stay by the Shrine.
        const fallen = battle.fighters.map(fighter => fighter.id === raiders[0].id ? { ...fighter, hp: 0 } : fighter);
        const next = raidersOf({ ...battle, fighters: fallen }, "p1");
        expect(next.map(fighter => fighter.id)).toEqual(raiders.map(fighter => fighter.id));
        // Another number of raiders is the fastest that many, the same order.
        expect(raidersOf(battle, "p1", 1)).toEqual(raiders.slice(0, 1));
        expect(raidersOf(battle, "p1", 0)).toEqual([]);
    });

    it("goes only for warbands that haven't lost a nest yet, and comes home once every one has", async () => {
        const battle = battleOf(await soloGame());
        const nests = warbandNests(battle.fighters, battle);
        expect(raidTargets(battle)).toEqual(nests);
        const owners = [...new Set(nests.map(nest => nest.owner))];
        const firstOf = (owner: string) => nests.find(nest => nest.owner === owner)!;
        const down = (fighters: readonly Fighter[], fallen: Fighter[]) => fighters.map(fighter => fallen.includes(fighter) ? { ...fighter, hp: 0 } : fighter);
        const struck = { ...battle, fighters: down(battle.fighters, [firstOf(owners[0])]) };
        expect(raidTargets(struck).some(nest => nest.owner === owners[0])).toBe(false);
        const everyOne = { ...battle, fighters: down(battle.fighters, owners.map(firstOf)) };
        expect(raidTargets(everyOne)).toEqual([]);
    });

    it("walks a raider towards the nearest nest", async () => {
        const game = await soloGame();
        const before = battleOf(game);
        const [raider] = raidersOf(before, "p1");
        const distanceBefore = nestDistance(before, raider);
        await raidTurn(game, "p1");
        const after = battleOf(game);
        const moved = after.fighters.find(fighter => fighter.id === raider.id)!;
        expect(moved.square).not.toBe(raider.square);
        expect(nestDistance(after, moved)).toBeLessThan(distanceBefore);
    }, 30_000);

    it("strikes a nest in its weapon's reach", async () => {
        const game = await soloGame();
        const battle = battleOf(game);
        const [raider] = raidersOf(battle, "p1");
        const nest = warbandNests(battle.fighters, battle).filter(isStanding)[0];
        // Set the raider down on a square its weapon reaches the nest from.
        const view = viewOf(battle, "p1");
        const taken = new Set(battle.fighters.filter(isStanding).map(fighter => fighter.square));
        const spot = battle.field.tiles.findIndex((tile, square) => tile.terrain.standable && !taken.has(square) && weaponReaches(view, { ...raider, square }, nest.square));
        expect(spot).toBeGreaterThanOrEqual(0);
        // `battleOf` reads a copy, so the square is set on the state the commands play against.
        game.specificGameState.fighters.find(fighter => fighter.id === raider.id)!.square = spot;
        const hp = nest.hp;
        await raidTurn(game, "p1");
        expect(battleOf(game).fighters.find(one => one.id === nest.id)!.hp).toBeLessThan(hp);
    }, 30_000);
});

describe("the guard's view", () => {
    it("points the objective at the Shrine, once per field", async () => {
        const game = await soloGame();
        const view = viewOf(battleOf(game), "p1");
        const guarded = guardedView(view);
        const shrine = shrineOf(view)!;
        expect(guarded.field.objectives[CENTRE]).toContain(shrine.square);
        expect(guarded.field.objectives[CENTRE]).not.toEqual(view.field.objectives[CENTRE]);
        expect(guarded.fighters).toBe(view.fighters);
        expect(guardedView(view).field).toBe(guarded.field);
        // The Shrine down, the view is as it was.
        const fallen = { ...view, fighters: view.fighters.map(fighter => fighter.id === shrine.id ? { ...fighter, hp: 0 } : fighter) };
        expect(guardedView(fallen)).toBe(fallen);
    });
});

describe("a battle with the raid on", () => {
    it("is fought to its end", async () => {
        const battle = await simulateBattle({ ...SOLO, size: "small" }, 2);
        expect(battle.endedRound).toBeGreaterThan(0);
        expect(battle.scenario).not.toContain("no raid");
    }, 60_000);
});
