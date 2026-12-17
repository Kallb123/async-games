import { describe, expect, it } from "vitest";
import { nextAction } from "../../src/games/RealmArena/ai";
import { battleOf, makeGame, musterAll } from "../../src/games/RealmArena/testFixtures";
import { ruleValuesOf, rulesetFor } from "../../src/games/RealmArena/rulesets";
import {
    applyOverrides, formatReport, parseOverrides, percentile, scenarioKey, settingsOf, simulateBattle, summarise, summariseAll, wilson,
    type BalanceScenario, type BattleSample,
} from "./realmArenaBalance";

// The arithmetic behind `npm run ra-balance`: the battles themselves are the
// engine's, played by the planner, and coop.test.ts already fights whole ones —
// all but one here, which holds which planner plays which side.

const SOLO: BalanceScenario = { players: 1, team: "realm", enemy: "swarm", mission: "holdOut", map: "sackedFort", difficulty: "normal", size: "normal", fog: false };

function sample(fields: Partial<BattleSample>): BattleSample {
    return {
        scenario: "s", seed: 1, won: false, detail: "overrun in round 3", endedRound: 3, rounds: 4,
        byRound: [], teamFielded: 4, enemyFielded: 6, teamDowned: 4, enemyDowned: 2, waves: [4], ms: 1000,
        ...fields,
    };
}

describe("the balance harness's scenarios", () => {
    it("names a scenario by what the host picked, leaving out what's normal, and the battlefield it's fought on", () => {
        // A Hold Out battlefield the team doesn't fit falls back (§35.3): Solo on the Ruined Fort, two on the Sacked Fort.
        expect(scenarioKey(SOLO)).toBe("1 player (Solo) vs Swarm · Hold Out (Ruined Fort)");
        expect(scenarioKey({ ...SOLO, players: 3, map: "sunkenVillage" })).toBe("3 players vs Swarm · Hold Out (Sunken Village)");
        expect(scenarioKey({ ...SOLO, players: 2, map: "sunkenVillage" })).toBe("2 players vs Swarm · Hold Out (Sacked Fort)");
        // A team of four has Hold Out's own battlefields to itself (§37).
        expect(scenarioKey({ ...SOLO, players: 4, map: "sunkenVillage" })).toBe("4 players vs Swarm · Hold Out (Sunken Village)");
        expect(scenarioKey({ ...SOLO, players: 4 })).toBe("4 players vs Swarm · Hold Out (Sacked Fort)");
        expect(scenarioKey({ ...SOLO, players: 2, map: "gate" })).toBe("2 players vs Swarm · Hold Out (gate fort)");
        expect(scenarioKey({ ...SOLO, players: 3, enemy: "realm", mission: "holdTheCentre", difficulty: "hard", size: "large", fog: true }))
            .toBe("3 players vs Realm · Hold the Centre · Hard, Large battle, fog");
        expect(scenarioKey({ ...SOLO, players: 2, team: "miners", enemy: "miners" })).toBe("2 players as Miners vs Miners · Hold Out (Sacked Fort)");
        // The rally policy (§39.4) is the default and unsaid; Rally always is named.
        // The Brood is in the catalogue of the rules that have it, and in none other.
        expect(scenarioKey({ ...SOLO, rules: 13, enemy: "brood" })).toBe("1 player (Solo) vs Brood · Hold Out (Ruined Fort) · rules v13");
        expect(scenarioKey({ ...SOLO, rules: 12, rally: "policy" })).toBe("1 player (Solo) vs Swarm · Hold Out (Ruined Fort) · rules v12");
        expect(scenarioKey({ ...SOLO, rules: 12, rally: "always" })).toBe("1 player (Solo) vs Swarm · Hold Out (Ruined Fort) · rules v12, rally always");
        // The temperaments (§39.8) are on by default and unsaid; off is named.
        expect(scenarioKey({ ...SOLO, rules: 12, temperaments: "off" })).toBe("1 player (Solo) vs Swarm · Hold Out (Ruined Fort) · rules v12, temperaments off");
    });

    it("sets a battle up as the host's choices would", () => {
        expect(settingsOf(SOLO)).toEqual({ coop: { enemy: "swarm", mission: "holdOut", map: "sackedFort" } });
        expect(settingsOf({ ...SOLO, mission: "holdTheCentre", difficulty: "easy", size: "small", fog: true }))
            .toEqual({ fog: true, size: "small", coop: { enemy: "swarm", difficulty: "easy" } });
        // Hold Out on the gate forts stores no map.
        expect(settingsOf({ ...SOLO, map: "gate" }).coop).toEqual({ enemy: "swarm", mission: "holdOut" });
        expect(settingsOf({ ...SOLO, map: "sunkenVillage" }).coop).toEqual({ enemy: "swarm", mission: "holdOut", map: "sunkenVillage" });
        expect(settingsOf({ ...SOLO, players: 4 }).coop).toEqual({ enemy: "swarm", mission: "holdOut", map: "sackedFort" });
        // A team of another faction is the one faction its players may muster from.
        expect(settingsOf({ ...SOLO, team: "miners" })).toMatchObject({ factions: ["miners"] });
    });
});

describe("the balance harness's rally choice (§39.4)", () => {
    it("fights a whole battle under rules 12, the team making each choice it owes, by either policy", async () => {
        for (const rally of ["policy", "always"] as const) {
            const battle = await simulateBattle({ ...SOLO, size: "small", rules: 12, rally }, 3);
            expect(battle.endedRound).toBeGreaterThan(0);
            expect(battle.waves.length).toBeGreaterThan(0);
        }
    }, 60_000);
});

describe("the balance harness's stars (realm-arena-hold-out.md §7)", () => {
    const BROOD: Partial<BattleSample> = { scenario: "brood", rounds: 15 };

    it("keeps the Shrine out of the team's counts, and reads its HP and the stars at the end", async () => {
        const battle = await simulateBattle({ ...SOLO, rules: 13, size: "small", enemy: "brood" }, 2);
        const game = makeGame(["p1"], {}, settingsOf({ ...SOLO, rules: 13, size: "small", enemy: "brood" }));
        await musterAll(game);
        const squad = battleOf(game).fighters.filter(fighter => fighter.owner === "p1").length;
        expect(battleOf(game).fighters.some(fighter => fighter.owner === "shrine")).toBe(true);
        expect(battle.teamFielded).toBe(squad);
        expect(battle.teamDowned).toBeLessThanOrEqual(squad);
        expect(Math.max(...battle.byRound.map(count => count.team), 0)).toBeLessThanOrEqual(squad);
        expect(typeof battle.shrineHp).toBe("number");
        expect(battle.shrineHp).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(battle.stars)).toBe(true);
        if (!battle.won) expect(battle.stars).toEqual([]);
        if (battle.brokeRound !== undefined) expect(battle.brokeRound).toBe(battle.endedRound);
    }, 60_000);

    it("adds the stars up over a scenario, and leaves them out of one whose samples have none", () => {
        const stats = summarise([
            sample({ ...BROOD, won: true, detail: "broke the Brood in round 9", endedRound: 9, stars: ["held", "broke", "unscathed"], brokeRound: 9, shrineHp: 30 }),
            sample({ ...BROOD, won: true, detail: "held the Shrine for all 15 rounds", endedRound: 15, stars: ["held"], shrineHp: 10 }),
            sample({ ...BROOD, won: true, detail: "broke the Brood in round 13", endedRound: 13, stars: ["held", "broke"], brokeRound: 13, shrineHp: 12 }),
            sample({ ...BROOD, detail: "the Shrine fell in round 7", endedRound: 7, stars: [], shrineHp: 0 }),
        ]);
        expect(stats.stars).toMatchObject({ atLeast: [0.75, 0.5, 0.25], byStar: { held: 0.75, broke: 0.5, unscathed: 0.25 }, broken: 2, brokeMean: 11, shrineHpMean: 13 });
        expect(stats.stars!.atLeastLow[0]).toBeLessThan(0.75);
        expect(stats.stars!.atLeastHigh[0]).toBeGreaterThan(0.75);
        expect(summarise([sample({})]).stars).toBeUndefined();
        // A scenario with a win-less Brood has none broken and a Shrine at 0.
        expect(summarise([sample({ ...BROOD, stars: [], shrineHp: 0 })]).stars).toMatchObject({ atLeast: [0, 0, 0], broken: 0, brokeMean: undefined, shrineHpMean: 0 });
    });

    it("tells the Shrine falling from the team being overrun in the endings", () => {
        const stats = summarise([
            sample({ detail: "the Shrine fell in round 7", stars: [] }), sample({ detail: "the Shrine fell in round 4", stars: [] }),
            sample({ detail: "overrun in round 6", stars: [] }), sample({ won: true, detail: "broke the Brood in round 12, on Hard", stars: ["held", "broke"] }),
            sample({ won: true, detail: "held the Shrine for all 15 rounds", stars: ["held"] }),
        ]);
        expect(stats.endings).toEqual([
            { detail: "the Shrine fell", count: 2 }, { detail: "overrun", count: 1 }, { detail: "broke the Brood", count: 1 }, { detail: "held the Shrine for all 15 rounds", count: 1 },
        ]);
    });

    it("prints the stars table only when a scenario has stars", () => {
        expect(formatReport(summariseAll([sample({})]))).not.toContain("Stars (Normal targets");
        const report = formatReport(summariseAll([
            sample({ ...BROOD, won: true, detail: "broke the Brood in round 9", endedRound: 9, stars: ["held", "broke"], brokeRound: 9, shrineHp: 12 }),
            sample({ scenario: "centre" }),
        ]));
        expect(report).toContain("### Stars (Normal targets §7: ★ 70–85%, ★★ 35–55%, ★★★ 10–25%)");
        expect(report).toContain("| Scenario | ★ | ★★ | ★★★ | Held | Struck the Brood | Unscathed | Brood broken (mean round) | Shrine HP at end |");
        expect(report).toContain("| brood | 100% (21%–100%) | 100% (21%–100%) | 0% (0%–79%) | 100% | 100% | 0% | 1 (round 9.0) | 12.0 |");
        expect(report.split("### Stars")[1].split("### brood")[0]).not.toContain("| centre |");
    });
});

describe("the balance harness's team planner", () => {
    it("asks the team's planner for the team's turns and never the warbands', and names it", async () => {
        // This checkout's planner under another name, noting whom it's asked for.
        const askedFor = new Set<string>();
        const planner = { nextAction: ((view, owner, ...rest) => (askedFor.add(owner), nextAction(view, owner, ...rest))) as typeof nextAction };
        const battle = await simulateBattle({ ...SOLO, size: "small" }, 1, { planner, label: "main @ 4ba0a86" });
        expect([...askedFor]).toEqual(["p1"]);
        expect(battle.teamPlanner).toBe("main @ 4ba0a86");
        expect(battle.scenario).toBe(`${scenarioKey({ ...SOLO, size: "small" })} · team plays main @ 4ba0a86`);
    }, 30_000);
});

describe("the balance harness's statistics", () => {
    it("takes percentiles by nearest rank", () => {
        expect(percentile([5, 1, 3, 2, 4], 0.5)).toBe(3);
        expect(percentile([5, 1, 3, 2, 4], 0.1)).toBe(1);
        expect(percentile([5, 1, 3, 2, 4], 0.9)).toBe(5);
        expect(percentile([], 0.5)).toBe(0);
    });

    it("gives a Wilson interval that stays inside 0–100% and narrows with more battles", () => {
        expect(wilson(0, 10).low).toBe(0);
        expect(wilson(0, 10).high).toBeCloseTo(0.278, 2);
        expect(wilson(10, 10).high).toBe(1);
        const few = wilson(5, 10), many = wilson(50, 100);
        expect(many.high - many.low).toBeLessThan(few.high - few.low);
        expect(many.low).toBeLessThan(0.5);
        expect(many.high).toBeGreaterThan(0.5);
    });

    it("adds a scenario's battles up round by round", () => {
        const stats = summarise([
            sample({ won: true, detail: "held out for all 4 rounds", endedRound: 4, teamDowned: 1, enemyDowned: 6,
                byRound: [{ team: 4, enemy: 5, teamHp: 20 }, { team: 4, enemy: 3, teamHp: 18 }, { team: 3, enemy: 9, teamHp: 10 }, { team: 3, enemy: 2, teamHp: 9 }] }),
            sample({ byRound: [{ team: 2, enemy: 6, teamHp: 8 }, { team: 1, enemy: 6, teamHp: 3 }] }),
        ]);
        expect(stats).toMatchObject({ battles: 2, wins: 1, winRate: 0.5, rounds: 4, endedMean: 3.5, overrunMean: 3, teamDowned: 2.5, enemyDowned: 4, exchange: 1.6 });
        // The lost battle was overrun in round 3, so only the win stands past round 2.
        expect(stats.survival).toEqual([1, 1, 0.5, 0.5]);
        expect(stats.teamByRound).toEqual([3, 2.5, 3, 3]);
        expect(stats.enemyByRound).toEqual([5.5, 4.5, 9, 2]);
        expect(stats.endings).toEqual([{ detail: "held out for all 4 rounds", count: 1 }, { detail: "overrun", count: 1 }]);
    });

    it("counts a battle won early as standing to the end, and leaves a round nobody reached blank", () => {
        const stats = summarise([sample({ won: true, detail: "beat the last wave in round 2, on Hard", endedRound: 2, byRound: [{ team: 1, enemy: 1, teamHp: 3 }] })]);
        expect(stats.survival).toEqual([1, 1, 1, 1]);
        expect(stats.teamByRound).toEqual([1, undefined, undefined, undefined]);
        expect(stats.endings).toEqual([{ detail: "beat the last wave", count: 1 }]);
        expect(stats.overrunMean).toBeUndefined();
    });

    it("groups battles by scenario and reports each", () => {
        const all = summariseAll([sample({ scenario: "a" }), sample({ scenario: "b", won: true }), sample({ scenario: "a", seed: 2 })]);
        expect(all.map(s => [s.scenario, s.battles, s.wins])).toEqual([["a", 2, 0], ["b", 1, 1]]);
        const report = formatReport(all);
        expect(report).toContain("| a | 2 | 0% (0%–66%) |");
        expect(report).toContain("### b");
        expect(report).toContain("| Team still standing | 100% | 100% | 100% | 100% |");
        expect(report).toContain("| Team characters left | — | — | — | — |");
        expect(report).not.toContain("the warbands play this checkout's");
    });

    it("says the warbands play this checkout's planner when the team plays another", () => {
        const [stats] = summariseAll([sample({ scenario: "a · team plays main @ 4ba0a86", teamPlanner: "main @ 4ba0a86" })]);
        expect(stats.teamPlanner).toBe("main @ 4ba0a86");
        expect(formatReport([stats])).toContain("the warbands play this checkout's");
    });
});

describe("the balance harness's overrides (--set)", () => {
    it("reads PATH=NUMBER pairs in path order and refuses anything else", () => {
        expect(parseOverrides("RULES.NEST_POINTS=10, CHARACTERS.broodQueen.hp=24,RULES.WAVE_GROWTH_POINTS=25", 12))
            .toEqual({ "CHARACTERS.broodQueen.hp": 24, "RULES.NEST_POINTS": 10, "RULES.WAVE_GROWTH_POINTS": 25 });
        // A rule that is null in the version fought isn't a number there.
        expect(() => parseOverrides("RULES.BANK_CAP=3", 8)).toThrow(/numeric rule/);
        for (const bad of ["RULES.NOPE=1", "RULES.COVER_PENALTY=1", "RULES.ARMOUR=x", "RULES.ARMOUR=", "RULES.ARMOUR=Infinity", "RULES.ARMOUR",
            "CHARACTERS.nobody.hp=3", "CHARACTERS.knight.hp=0", "CHARACTERS.knight.range=3", "CHARACTERS.knight.points=-1", "ABILITIES.heal.hp=3", "RULES.ARMOUR=1,RULES.ARMOUR=2"]) {
            expect(() => parseOverrides(bad, 12), bad).toThrow(/--set/);
        }
    });

    it("takes a character's points and threat, and a difficulty step's numbers, in the versions that have them", () => {
        expect(parseOverrides("CHARACTERS.knight.points=3,CHARACTERS.broodSkitterling.threat=2,HOLD_OUT_DIFFICULTY.hard.shrineHp=-15,HOLD_OUT_DIFFICULTY.easy.spawnThreat=0", 13)).toEqual({
            "CHARACTERS.knight.points": 3, "CHARACTERS.broodSkitterling.threat": 2, "HOLD_OUT_DIFFICULTY.easy.spawnThreat": 0, "HOLD_OUT_DIFFICULTY.hard.shrineHp": -15,
        });
        expect(parseOverrides("CHARACTERS.knight.points=3", 12)).toEqual({ "CHARACTERS.knight.points": 3 });
        // A threat only on a character the horde buys, and none below 0 for threat or points.
        expect(() => parseOverrides("CHARACTERS.knight.threat=2", 13)).toThrow(/no threat/);
        expect(() => parseOverrides("CHARACTERS.broodSkitterling.threat=-1", 13)).toThrow(/below 0/);
        expect(() => parseOverrides("CHARACTERS.broodSkitterling.points=-1", 13)).toThrow(/below 0/);
        expect(() => parseOverrides("CHARACTERS.broodSkitterling.hp=0", 13)).toThrow(/above 0/);
        for (const bad of ["HOLD_OUT_DIFFICULTY.brutal.nestHp=1", "HOLD_OUT_DIFFICULTY.hard.armour=1", "HOLD_OUT_DIFFICULTY.hard.nestHp.x=1", "HOLD_OUT_DIFFICULTY.hard=1"]) {
            expect(() => parseOverrides(bad, 13), bad).toThrow(/HOLD_OUT_DIFFICULTY\.<easy/);
        }
        // Version 12 has no difficulty steps to move.
        expect(() => parseOverrides("HOLD_OUT_DIFFICULTY.hard.nestHp=1", 12)).toThrow(/no HOLD_OUT_DIFFICULTY/);
        // The refusal for any other path lists every form.
        expect(() => parseOverrides("NOPE=1", 13)).toThrow(/RULES\.<KEY>, CHARACTERS\.<id>\.<hp\|threat\|points> or HOLD_OUT_DIFFICULTY/);
    });

    it("names the overrides in the scenario", () => {
        expect(scenarioKey({ ...SOLO, rules: 12, set: { "RULES.NEST_POINTS": 10, "RULES.WAVE_GROWTH_POINTS": 25 } }))
            .toBe("1 player (Solo) vs Swarm · Hold Out (Ruined Fort) · rules v12, set RULES.NEST_POINTS=10 RULES.WAVE_GROWTH_POINTS=25");
        expect(scenarioKey({ ...SOLO, rules: 12, set: {} })).toBe(scenarioKey({ ...SOLO, rules: 12 }));
    });

    it("reaches the version fought and no other, and goes when the next scenario has none", () => {
        const v11 = { armour: ruleValuesOf({ rulesVersion: 11 }).ARMOUR, hp: rulesetFor(11).CHARACTERS.knight.hp, growth12: rulesetFor(12).RULES.WAVE_GROWTH_POINTS, hp12: rulesetFor(12).CHARACTERS.knight.hp, queen: rulesetFor(12).CHARACTERS.broodQueen.hp };
        try {
            applyOverrides({ rules: 12, set: { "RULES.WAVE_GROWTH_POINTS": 30, "RULES.ARMOUR": 3, "CHARACTERS.knight.hp": 99 } });
            expect(v11.growth12).not.toBe(30);
            expect(ruleValuesOf({ rulesVersion: 12 }).WAVE_GROWTH_POINTS).toBe(30);
            expect(ruleValuesOf({ rulesVersion: 12 }).ARMOUR).toBe(3);
            expect(rulesetFor(12).CHARACTERS.knight.hp).toBe(99);
            expect(rulesetFor(12).CHARACTERS.broodQueen.hp).toBe(v11.queen);
            expect(ruleValuesOf({ rulesVersion: 11 }).ARMOUR).toBe(v11.armour);
            expect(rulesetFor(11).CHARACTERS.knight.hp).toBe(v11.hp);
            applyOverrides({ rules: 12 });
            expect(ruleValuesOf({ rulesVersion: 12 }).WAVE_GROWTH_POINTS).toBe(v11.growth12);
            expect(rulesetFor(12).CHARACTERS.knight.hp).toBe(v11.hp12);
        } finally {
            applyOverrides({});
        }
    });

    it("moves a character's several fields and a difficulty step on a copy, at version 13 only, and puts them back", () => {
        const before = { skitter: { ...rulesetFor(13).CHARACTERS.broodSkitterling }, hard: { ...ruleValuesOf({ rulesVersion: 13 }).HOLD_OUT_DIFFICULTY!.hard }, steps: ruleValuesOf({ rulesVersion: 13 }).HOLD_OUT_DIFFICULTY };
        try {
            applyOverrides({ rules: 13, set: { "CHARACTERS.broodSkitterling.threat": 5, "CHARACTERS.broodSkitterling.points": 7, "HOLD_OUT_DIFFICULTY.hard.nestHp": 9, "HOLD_OUT_DIFFICULTY.hard.shrineHp": -4 } });
            expect(rulesetFor(13).CHARACTERS.broodSkitterling).toMatchObject({ ...before.skitter, threat: 5, points: 7 });
            expect(ruleValuesOf({ rulesVersion: 13 }).HOLD_OUT_DIFFICULTY!.hard).toEqual({ ...before.hard, nestHp: 9, shrineHp: -4 });
            expect(ruleValuesOf({ rulesVersion: 13 }).HOLD_OUT_DIFFICULTY!.easy).toEqual(before.steps!.easy);
            // The shared catalogue's own objects were never written to.
            expect(before.steps!.hard).toEqual(before.hard);
            expect(rulesetFor(12).CHARACTERS.broodSkitterling?.threat).not.toBe(5);
            applyOverrides({});
            expect(rulesetFor(13).CHARACTERS.broodSkitterling).toEqual(before.skitter);
            expect(ruleValuesOf({ rulesVersion: 13 }).HOLD_OUT_DIFFICULTY).toBe(before.steps);
        } finally {
            applyOverrides({});
        }
    });
});
