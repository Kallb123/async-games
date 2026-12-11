// Writes the Realm Arena rendering bench's fixtures (bench/realmarena/fixtures/):
// a Hold Out battle at its busiest, frozen, so every run of the bench draws
// exactly the same board and plays exactly the same enemy turn, whatever the
// rules have done since. Rerun it (`npm run ra-bench:fixture`) only on purpose —
// a new fixture makes numbers taken before it incomparable with numbers after.
//
// The battle: three players in co-op against the Realm's warbands on the Sacked
// Fort, large and hard, played by the engine's own command pipeline
// (testFixtures.ts) with every roll drawn from a seed. Its rounds are moved on
// to just before the last wave, the team ends its turns until that wave lands
// (27 warband characters on the board, 42 in all), and the fixture is the End
// turn after that: the board before and after, as the first player is sent it,
// and the step their client plays (one part per warband action). Two of them:
// `holdout`, in the open, where every figure is drawn, and `holdout-fog`, the
// same battle in fog of war (§27), where fewer are drawn but the board dims
// what the squad can't see and the page sweeps its sight lines every part.
//
// And two for scale, in the open: `holdout-8k` and `holdout-16k`, the same
// battle on a Sacked Fort grown to 92 and 128 squares across (8,464 and 16,384
// tiles, scaledMap.ts), standing in for a bigger game's map. Same seed, same
// team, same warbands; more ground.
//
// And one for the Brood (realm-arena-hold-out.md §4.4, §8.2): `holdout-horde`,
// the same team on the same Sacked Fort in rules version 13, where Hold Out is
// fought against the Brood and its nests produce it every round. The battle is
// moved on to its late rounds, and each warband's banked threat is topped up
// before every End turn, so its nests buy all the caps allow; the team ends its
// turns until every warband with a nest standing has `HORDE_CAP` minions on the
// board, and the fixture is the End turn after that — three full hordes taking
// their turns. Its numbers say what a full horde costs to draw, which is what
// `HORDE_CAP` has to be set against.
//
// Every fixture is written by a run unless the run names some
// (`npm run ra-bench:fixture -- holdout-horde`): rewriting one nobody asked for
// would quietly break the comparison with numbers taken before.

import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { addFighter, battleOf, endTurnBy, makeGame, musterAll, play, takeRally, type RealmArenaTestGame } from "@/games/RealmArena/testFixtures";
import { freeSquares, isMinion, isStanding, isWarband, lastWaveRound, spawnThemeOf, warbandNests, warbandsFor } from "@/games/RealmArena/rules";
import { rulesetOf, ruleValuesOf } from "@/games/RealmArena/rulesets";
import { factionById } from "@/games/RealmArena/characters";
import { distance } from "@/utils/games/battlefield/terrain";
import { battleRoundsOf } from "@/games/RealmArena/RealmArenaLogic";
import { gameStateToModel, stepOutcomeToModel } from "@/games/RealmArena/RealmArenaModels";
import type { RealmArenaSettings } from "@/games/RealmArena/RealmArenaModels";
import { seedRolls } from "../../scripts/lib/realmArenaBalance";
import { registerScaledSackedFort } from "./scaledMap";

const SEED = 7;
const VIEWER = "a";
const PLAYERS = ["a", "b", "c"];
const COOP = { enemy: "realm", mission: "holdOut", difficulty: "hard", map: "sackedFort" } as const;
/** The rules version whose Hold Out is the Brood's, with nests that produce it (realm-arena-hold-out.md §5). */
const BROOD_RULES = 13;
const FIXTURES: Record<string, { settings: RealmArenaSettings; across?: number; horde?: boolean }> = {
    "holdout": { settings: { size: "large", coop: COOP } },
    "holdout-fog": { settings: { fog: true, size: "large", coop: COOP } },
    "holdout-8k": { settings: { size: "large", coop: COOP }, across: 92 },
    "holdout-16k": { settings: { size: "large", coop: COOP }, across: 128 },
    "holdout-horde": { settings: { size: "large", rulesVersion: BROOD_RULES, coop: COOP }, horde: true },
};
/** The time the clock stands at while the battle is played. */
const CLOCK = Date.UTC(2026, 9, 14);
/** How many rounds short of the last wave the battle is set, so the End turns played land it. */
const ROUNDS_SHORT = 2;
/** The rounds a horde fixture's battle is moved on to: into the Brood's last theme, with the cap still rounds away. */
const HORDE_ROUNDS = 9;
/** The threat each warband's bank is topped up to before every End turn of a horde fixture: more than its caps can spend. */
const HORDE_THREAT = 200;
const OUT = new URL("./fixtures/", import.meta.url);

async function write(name: string) {
    const { settings, across, horde } = FIXTURES[name];
    // Put back once written (an error ends the run anyway).
    const restore = across ? registerScaledSackedFort(across) : undefined;
    seedRolls(SEED);
    // The clock stood still, so the warbands' planning guard (`WARBAND_DEADLINE_MS`)
    // never cuts a turn short on a busy machine: the fixture is the seed's alone.
    Date.now = () => CLOCK;

    const game = makeGame(PLAYERS, {}, settings);
    await musterAll(game);
    if (horde) await fillHordes(game);
    else await landLastWave(game);

    const gs = game.specificGameState;
    await takeRally(game);
    const before = gameStateToModel(structuredClone(gs), VIEWER, null);
    const { outcome, computer } = await play(game, endTurnBy(VIEWER));
    if (!outcome.validMove) throw new Error("the viewer's End turn was refused");
    const after = gameStateToModel(gs, VIEWER, null);
    // Since command version 13 (realm-arena-hold-out.md §3) the warband's turn is a command of its own, played after the End turn.
    const own = stepOutcomeToModel(outcome, VIEWER, gs);
    const step = own?.parts ? own : computer[0] && stepOutcomeToModel(computer[0].outcome, VIEWER, gs);
    if (!step?.parts || step.parts.length < 5) throw new Error(`the End turn played only ${step?.parts?.length ?? 0} parts`);

    const fixture = {
        about: "Realm Arena rendering bench fixture: written by bench/realmarena/fixture.ts, drawn by bench/realmarena/BenchApp.tsx. Don't edit by hand.",
        name,
        recipe: { seed: SEED, players: PLAYERS, settings, ...horde ? { hordeRounds: HORDE_ROUNDS, hordeThreat: HORDE_THREAT } : { roundsShort: ROUNDS_SHORT }, ...across ? { across } : {} },
        viewer: VIEWER,
        seats: PLAYERS,
        before,
        after,
        step,
    };
    const json = `${JSON.stringify(fixture)}\n`;
    const file = new URL(`${name}.json`, OUT);
    writeFileSync(file, json);
    const counts = `${after.fighters.length} figures (${after.fighters.filter(fighter => isWarband(fighter.owner)).length} warband), ${step.parts.length} parts`;
    console.log(`Wrote ${file.pathname}: ${counts}, ${(json.length / 1024).toFixed(0)} KB, sha256 ${createHash("sha256").update(json).digest("hex").slice(0, 12)}`);
    restore?.();
}

/** Version 12's busiest moment: the team ends its turns, untouched by anything but the warbands, until the last wave has landed and it's the viewer's turn again. */
async function landLastWave(game: RealmArenaTestGame) {
    const gs = game.specificGameState;
    gs.roundsPlayed = lastWaveRound(battleRoundsOf(gs)) - ROUNDS_SHORT;
    const warbands = () => gs.fighters.filter(fighter => isWarband(fighter.owner) && isStanding(fighter)).length;
    let landed = false;
    for (let turn = 0; turn < 12 && !(landed && game.currentTurn === VIEWER); turn++) {
        const before = warbands();
        await endTurn(game);
        if (warbands() > before + 5) landed = true;
    }
    if (!landed || game.complete) throw new Error("the last wave never landed");
}

/**
 * Version 13's: the battle moved on to `HORDE_ROUNDS`, and a round played with
 * every warband's bank topped up to `HORDE_THREAT` before each End turn, so the
 * nests buy all the room around them allows and the first of each horde walks
 * out towards the team. What finds no room by a nest isn't bought, and the
 * team's watch downs some, so a horde fills a few minions a turn and the team
 * would fall long before every one was full. So once the round is played,
 * each warband with a nest standing is topped up to `HORDE_CAP` minions of its
 * theme on the free squares nearest its nests, as its nests would have stood
 * them given the room.
 */
async function fillHordes(game: RealmArenaTestGame) {
    const gs = game.specificGameState;
    const { HORDE_CAP } = ruleValuesOf(gs);
    if (!HORDE_CAP) throw new Error(`rules version ${gs.rulesVersion} has no HORDE_CAP`);
    gs.roundsPlayed = HORDE_ROUNDS;
    for (let turn = 0; turn < PLAYERS.length; turn++) {
        gs.threat = Object.fromEntries(producing(gs).map(owner => [owner, HORDE_THREAT]));
        await endTurn(game);
        if (game.complete) throw new Error("the battle ended before the hordes were full");
    }
    if (game.currentTurn !== VIEWER) throw new Error(`the round ended on ${game.currentTurn}'s turn`);
    const { CHARACTERS } = rulesetOf(gs);
    const theme = spawnThemeOf(factionById(gs.coop?.enemy, gs), gs.roundsPlayed + 1, gs);
    const minions = theme?.buys.filter(character => CHARACTERS[character].minion) ?? [];
    if (minions.length === 0) throw new Error("the round's theme buys no minions");
    const owners = producing(gs);
    if (owners.length === 0) throw new Error("every nest fell before the hordes were full");
    for (const owner of owners) {
        const field = battleOf(game).field;
        const nests = nestsOf(gs, owner);
        const near = (square: number) => Math.min(...nests.map(nest => distance(field, square, nest.square)));
        const room = freeSquares(gs, field.tiles.flatMap((tile, square) => tile.terrain.standable ? [square] : []))
            .sort((x, y) => near(x) - near(y) || x - y);
        const missing = HORDE_CAP - gs.fighters.filter(fighter => fighter.owner === owner && isStanding(fighter) && isMinion(fighter, gs)).length;
        for (let k = 0; k < missing; k++) addFighter(game, owner, minions[k % minions.length], room[k]);
    }
}

/** The warbands with a nest standing: those whose nests produce. */
const producing = (gs: RealmArenaTestGame["specificGameState"]) => warbandsFor(PLAYERS).filter(owner => nestsOf(gs, owner).length > 0);

/** A warband's nests still standing. */
const nestsOf = (gs: RealmArenaTestGame["specificGameState"], owner: string) =>
    warbandNests(gs.fighters, gs).filter(nest => nest.owner === owner && isStanding(nest));

async function endTurn(game: RealmArenaTestGame) {
    await takeRally(game);
    const { outcome } = await play(game, endTurnBy(game.currentTurn));
    if (!outcome.validMove) throw new Error(`${game.currentTurn}'s End turn was refused`);
}

async function main() {
    mkdirSync(OUT, { recursive: true });
    const asked = process.argv.slice(2);
    for (const name of asked) if (!FIXTURES[name]) throw new Error(`no fixture "${name}": ${Object.keys(FIXTURES).join(", ")}`);
    for (const name of asked.length ? asked : Object.keys(FIXTURES)) await write(name);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
