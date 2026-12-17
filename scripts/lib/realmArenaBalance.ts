// Realm Arena's balance harness (docs/games/realm-arena.md §29.11, §30): whole
// co-op battles fought from the muster to their end with the computer's
// planner (`nextAction`) playing the team as well as the warbands, through the
// same command pipeline a live battle runs, and the statistics they add up to.
// `scripts/realmarena-balance.ts` runs hundreds of them across every core and
// prints the report; the `Realm Arena balance` workflow runs it on demand.
//
// The planner plays the team as it plays a warband: by its own score, heading
// for the keep, with no plan beyond the action in front of it. A team of people
// should do better, so read the numbers as a floor and as a comparison — the
// same seeds under two versions of the rules — rather than as the odds a
// player faces. To compare two versions of the planner itself, the team can
// play another (`TeamPlanner`, an older one) while the warbands play this
// checkout's, so the change shows as the warbands' alone.

import { nextAction, temperamentSwitch, turnMemo } from "../../src/games/RealmArena/ai";
import { DIFFICULTY_NAMES, BATTLE_SIZE_NAMES, type BattleSize, type Difficulty, type FactionId } from "../../src/games/RealmArena/characters";
import type { RealmArenaSettings } from "../../src/games/RealmArena/RealmArenaModels";
import { battlefieldById, mapFor, type CoopMap } from "../../src/games/RealmArena/maps";
import { CURRENT_RULESET_VERSION, overrideRulesetForExperiment, rulesetFor, type RealmArenaRuleset } from "../../src/games/RealmArena/rulesets";
import type { RealmArenaRuleValues } from "../../src/games/RealmArena/ruleValues";
import { battleRoundsOf, owesRally } from "../../src/games/RealmArena/RealmArenaLogic";
import { defaultRally, rallyOptionsOf, rallyTotal, reinforcedHp, type RallyAction } from "../../src/games/RealmArena/rally";
import { ACTION_POINTS, HOLD_OUT_STAR_INFO, HOLD_OUT_STARS, isStanding, isWarband, SHRINE_OWNER, shrineOf, viewOf, warbandNests, waveArrives, type BattleState, type Fighter, type HoldOutStar } from "../../src/games/RealmArena/rules";
import { actBy, battleOf, endTurnBy, makeGame, musterAll, play, seededRandomValues } from "../../src/games/RealmArena/testFixtures";
import { percentile as sortedPercentile } from "../../src/utils/performance";
import { DEFAULT_RAIDERS, guardedView, raids, raidTurn } from "./realmArenaRaid";

export type Mission = "holdOut" | "holdTheCentre";
/** Hold Out's own battlefields by name, or the gate fort for the team's size (§30.9). */
export type CoopMapChoice = CoopMap | "gate";

/** One kind of battle to fight over and over: what a host picks on the setup screen. */
export interface BalanceScenario {
    /** The team's size: 1 is Solo (§30.6). */
    players: number;
    /** The faction every player of the team musters from (B6): its ready-made squad, as the warbands' are theirs. */
    team: FactionId;
    enemy: FactionId;
    mission: Mission;
    /** Hold Out's battlefield (§30.9); Hold the Centre is always fought on the gate forts. */
    map: CoopMapChoice;
    difficulty: Difficulty;
    size: BattleSize;
    fog: boolean;
    /** The rules version to fight under (`--rules`); absent is the current one, and leaves the scenario's name as it was. */
    rules?: number;
    /**
     * How the team answers the rally's choice (§39.4) in a battle whose rules
     * make it one (`--rally`): the policy `rallyChoiceFor` describes, or Rally
     * every time. Absent is the policy, and leaves the scenario's name as it
     * was; it changes nothing under rules that have no choice.
     */
    rally?: RallyPolicy;
    /**
     * Whether the Swarm's temperaments (§39.8) shape the planner's choices
     * (`--temperaments`): set on `temperamentSwitch` as each battle begins.
     * Absent is on, as in the game, and leaves the scenario's name as it was;
     * `"off"` is named in it, to see what they do (§40.5).
     */
    temperaments?: "off";
    /**
     * Whether the team raids the nests (`--raid`, `realmArenaRaid.ts`): each
     * player's two fastest characters walk to the nearest standing nest and
     * break it, the rest guarding the Shrine. Absent is on, and leaves the
     * scenario's name as it was; `"off"` is named in it, and so is a number,
     * which sends that many of each player's characters instead of two (none
     * leaves only the guards by the Shrine). It changes nothing under rules
     * whose nests don't produce the enemy.
     */
    raid?: "off" | number;
    /**
     * Numbers overriding the catalogue's own (`--set`), by path, in path order:
     * `RULES.<KEY>`, `CHARACTERS.<id>.<hp|threat|points>` or
     * `HOLD_OUT_DIFFICULTY.<step>.<field>` (`parseOverrides`). Applied to the
     * rules version being fought before each battle, in whichever process fights
     * it. Absent is the catalogue as registered, and leaves the scenario's name
     * as it was; the overrides are named in it, so samples fought under
     * different ones never merge.
     */
    set?: Readonly<Record<string, number>>;
}

/** The optional numeric rule values (`RealmArenaRuleValues`): absent from older catalogues, but a rule the engine reads whenever it's there. */
const OPTIONAL_NUMERIC_RULES = ["WAVE_GROWTH_POINTS", "WAVE_CAP", "NEST_POINTS"] as const satisfies readonly (keyof RealmArenaRuleValues)[];

/** The character fields `--set` may change: `hp` above 0, and the Brood's `threat` and every character's `points` from 0 up. */
const CHARACTER_FIELDS = ["hp", "threat", "points"] as const;
type CharacterField = (typeof CHARACTER_FIELDS)[number];

/** The difficulty steps `--set` may reach, and the three numbers each carries (`HoldOutDifficulty`). */
const DIFFICULTY_STEPS = ["easy", "normal", "hard"] as const;
const DIFFICULTY_FIELDS = ["spawnThreat", "nestHp", "shrineHp"] as const;

/** Every path form `--set` accepts, as its refusals say them. */
const OVERRIDE_FORMS = "RULES.<KEY>, CHARACTERS.<id>.<hp|threat|points> or HOLD_OUT_DIFFICULTY.<easy|normal|hard>.<spawnThreat|nestHp|shrineHp>";

/** Refuses a `--set` path or value the version fought can't take: not a numeric rule, an unknown character or field, an HP at or below 0, a negative threat or points, a threat on a character without one, a difficulty the version lacks, or any other path. */
function checkOverride(path: string, value: number, ruleset: RealmArenaRuleset, rulesVersion: number): void {
    const parts = path.split(".");
    if (parts[0] === "RULES" && parts.length === 2) {
        const key = parts[1] as keyof RealmArenaRuleValues;
        const known = Object.hasOwn(ruleset.RULES, key) ? typeof ruleset.RULES[key] === "number" : (OPTIONAL_NUMERIC_RULES as readonly string[]).includes(key);
        if (!known) throw new Error(`--set: "${path}" isn't a numeric rule of rules version ${rulesVersion}`);
    } else if (parts[0] === "CHARACTERS" && parts.length === 3 && (CHARACTER_FIELDS as readonly string[]).includes(parts[2])) {
        const [, id, field] = parts as [string, string, CharacterField];
        if (!Object.hasOwn(ruleset.CHARACTERS, id)) throw new Error(`--set: "${path}": rules version ${rulesVersion} has no character "${id}"`);
        if (field === "hp" && value <= 0) throw new Error(`--set: "${path}" must be above 0`);
        if (field !== "hp" && value < 0) throw new Error(`--set: "${path}" can't be below 0`);
        // A threat prices a character the horde buys; a typo on one it never buys would change nothing, so it fails.
        if (field === "threat" && ruleset.CHARACTERS[id as keyof RealmArenaRuleset["CHARACTERS"]].threat === undefined) throw new Error(`--set: "${path}": "${id}" has no threat in rules version ${rulesVersion}`);
    } else if (parts[0] === "HOLD_OUT_DIFFICULTY" && parts.length === 3 && (DIFFICULTY_STEPS as readonly string[]).includes(parts[1]) && (DIFFICULTY_FIELDS as readonly string[]).includes(parts[2])) {
        if (!ruleset.RULES.HOLD_OUT_DIFFICULTY) throw new Error(`--set: "${path}": rules version ${rulesVersion} has no HOLD_OUT_DIFFICULTY`);
    } else {
        throw new Error(`--set: "${path}" isn't ${OVERRIDE_FORMS}`);
    }
}

/**
 * What `--set` may change, and what it takes effect on: the numeric values of
 * `rulesVersion`'s `RULES` (and the optional ones above); a character's `hp`,
 * which is also the HP a Reinforce returns it at (half, `reinforcedHp`), its
 * `points` (what a warband's wave and a knock-out are priced in) and, for a
 * character the horde buys, its `threat` (what a nest's hatching buys it at);
 * and a `HOLD_OUT_DIFFICULTY` step's `spawnThreat`, `nestHp` and `shrineHp`,
 * which Easy and Hard are tuned by (any number, a negative one included).
 * The engine reads every one of them through `ruleValuesOf(game)` /
 * `rulesetOf(game)` / `holdOutDifficultyOf(game)` — a module constant like
 * `TEAM_HP_FACTOR` is only what the guide prints — so each takes effect in a
 * battle. Anything else is refused:
 * a value that isn't a plain number (`BANK_CAP: null`, `COVER_PENALTY`, the lists).
 * Returns the overrides in path order.
 */
export function parseOverrides(text: string, rulesVersion: number = CURRENT_RULESET_VERSION): Record<string, number> {
    const ruleset = rulesetFor(rulesVersion);
    const found = new Map<string, number>();
    for (const entry of text.split(",").map(part => part.trim()).filter(Boolean)) {
        const match = /^([^=\s]+)=(.*)$/.exec(entry);
        if (!match) throw new Error(`--set: "${entry}" isn't PATH=NUMBER`);
        const [, path, raw] = match;
        const value = raw.trim() === "" ? NaN : Number(raw);
        if (!Number.isFinite(value)) throw new Error(`--set: "${path}" needs a finite number, not "${raw}"`);
        checkOverride(path, value, ruleset, rulesVersion);
        if (found.has(path)) throw new Error(`--set: "${path}" is given twice`);
        found.set(path, value);
    }
    return Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b)));
}

let overriddenVersion: number | undefined;

/**
 * Makes `rulesetFor(scenario's rules version)` answer with a copy of the
 * catalogue carrying `scenario.set`, and every other version as registered: the
 * shared, frozen catalogues are never touched, so v11 keeps what v12 reuses of
 * it. Undoes whatever an earlier scenario set. Idempotent, so every battle may
 * call it; the process's rules are this scenario's from here on.
 */
export function applyOverrides(scenario: Pick<BalanceScenario, "rules" | "set">): void {
    if (overriddenVersion !== undefined) overrideRulesetForExperiment(overriddenVersion, undefined);
    overriddenVersion = undefined;
    if (!scenario.set || Object.keys(scenario.set).length === 0) return;
    const version = scenario.rules ?? CURRENT_RULESET_VERSION;
    const base = rulesetFor(version);
    for (const [path, value] of Object.entries(scenario.set)) checkOverride(path, value, base, version);
    const rules: Record<string, unknown> = { ...base.RULES };
    const characters: Record<string, unknown> = { ...base.CHARACTERS };
    let difficulty: Record<string, Record<string, number>> | undefined;
    for (const [path, value] of Object.entries(scenario.set)) {
        const [group, id, field] = path.split(".");
        if (group === "RULES") rules[id] = value;
        else if (group === "CHARACTERS") characters[id] = { ...characters[id] as object, [field]: value };
        else {
            // Copied once, steps and all, so the frozen catalogue's own steps are never written to.
            difficulty ??= Object.fromEntries(Object.entries(base.RULES.HOLD_OUT_DIFFICULTY!).map(([step, numbers]) => [step, { ...numbers }]));
            difficulty[id][field] = value;
        }
    }
    if (difficulty) rules.HOLD_OUT_DIFFICULTY = difficulty;
    overrideRulesetForExperiment(version, { ...base, RULES: rules as unknown as RealmArenaRuleValues, CHARACTERS: characters as unknown as RealmArenaRuleset["CHARACTERS"] });
    overriddenVersion = version;
}

/** How the harness's team makes a rally choice (`--rally`). */
export type RallyPolicy = "policy" | "always";

/**
 * What the harness's team chooses when a wave leaves it a rally to make
 * (§39.4). The planner scores battles, not menus, so the harness answers for
 * it, and `ai.ts` knows nothing of it (a warband never rallies). The policy
 * prices a Reinforce and a Rally in the one currency, HP: Reinforce when the
 * best downed character would return (half its max HP) with more than half of
 * what a Rally would hand back to this player's own standing characters,
 * otherwise Rally. A player with nobody standing has no Rally to price, so
 * takes `defaultRally`. Resupply is never chosen: the planner's items are a minor part
 * of its play and a menu row it can't weigh. `always` is Rally every time, the
 * heal as it was before the choice, for the player's own squad.
 */
export function rallyChoiceFor(battle: BattleState, seats: readonly string[], player: string, policy: RallyPolicy = "policy"): RallyAction {
    const rally: RallyAction = { kind: "rally", choice: "rally" };
    if (policy === "always") return rally;
    // Nobody standing has no Rally to price: the default's Reinforce, or Rally when there's no room.
    if (!battle.fighters.some(fighter => fighter.owner === player && isStanding(fighter))) return defaultRally(battle, seats, player);
    const reinforce = rallyOptionsOf(battle, seats, player).find(option => option.choice === "reinforce");
    if (!reinforce?.available) return rally;
    const best = reinforce.downed!.reduce((a, b) => reinforcedHp(b, battle) > reinforcedHp(a, battle) ? b : a);
    return reinforcedHp(best, battle) > rallyTotal(battle, player) / 2 ? { kind: "rally", choice: "reinforce", fighter: best.id } : rally;
}

/**
 * What plays a side: the planner's `nextAction`, and its turn's memo where it
 * has one (`turnMemo` came after the planner, so an older one may not).
 */
export interface Planner {
    nextAction: typeof nextAction;
    turnMemo?: typeof turnMemo;
}

/** A planner other than this checkout's for the team to play, and the name the report gives it: "main @ 4ba0a86". */
export interface TeamPlanner {
    planner: Planner;
    label: string;
}

/** One side's strength at the end of a round. */
export interface RoundCount {
    team: number;
    enemy: number;
    teamHp: number;
}

/** What one battle came to. */
export interface BattleSample {
    /** The scenario's name (`scenarioKey`), and the team's planner after it when it isn't this checkout's. */
    scenario: string;
    /** The team's planner, when it isn't this checkout's (`TeamPlanner`). */
    teamPlanner?: string;
    seed: number;
    won: boolean;
    /** The ending's own words: "overrun in round 6", "held out for all 13 rounds". */
    detail: string;
    /** The round the battle ended in, counted from 1. */
    endedRound: number;
    rounds: number;
    /** Who stood at the end of each round played, the first first. */
    byRound: RoundCount[];
    /** How many characters the team mustered. */
    teamFielded: number;
    /** How many characters the enemy fielded in all, every wave's included. */
    enemyFielded: number;
    teamDowned: number;
    enemyDowned: number;
    /** The rounds a wave landed as. */
    waves: number[];
    /**
     * The stars the win earned (`specificGameState.stars`, set by the engine on a
     * won Hold Out whose nests produce the enemy): empty on a loss there, absent
     * where the mission has none. Optional so samples fought before stars still merge.
     */
    stars?: HoldOutStar[];
    /** The round the whole Brood broke in, every nest down (the round the battle ended in); absent when it didn't. */
    brokeRound?: number;
    /** The Shrine's HP at the end, never below 0; absent where there's no Shrine. */
    shrineHp?: number;
    ms: number;
}

/** The name a scenario's samples are grouped under, and the report heads it with. */
export function scenarioKey(s: BalanceScenario): string {
    const seats = s.players === 1 ? "1 player (Solo)" : `${s.players} players`;
    // A Realm team, as every scenario was before the team could choose, is left unsaid.
    const team = s.team === "realm" ? seats : `${seats} as ${factionName(s.team, s.rules)}`;
    const mission = s.mission === "holdOut" ? `Hold Out (${s.map === "gate" ? "gate fort" : battlefieldById(mapFor(s.players, true, s.map)).name})` : "Hold the Centre";
    const extras = [
        s.difficulty !== "normal" ? DIFFICULTY_NAMES[s.difficulty] : undefined,
        s.size !== "normal" ? `${BATTLE_SIZE_NAMES[s.size]} battle` : undefined,
        s.fog ? "fog" : undefined,
        s.rules !== undefined ? `rules v${s.rules}` : undefined,
        s.rally === "always" ? "rally always" : undefined,
        s.temperaments === "off" ? "temperaments off" : undefined,
        s.raid === "off" ? "no raid" : typeof s.raid === "number" ? `${s.raid} raider${s.raid === 1 ? "" : "s"} each` : undefined,
        s.set && Object.keys(s.set).length > 0 ? `set ${Object.entries(s.set).map(([path, value]) => `${path}=${value}`).join(" ")}` : undefined,
    ].filter(Boolean);
    return `${team} vs ${factionName(s.enemy, s.rules)} · ${mission}${extras.length ? ` · ${extras.join(", ")}` : ""}`;
}

/** A faction as a scenario's name says it: "Realm", "Swarm", "Miners", and "Brood" under the rules that have one (a computer-only faction is in the catalogue fought, not in today's). */
const factionName = (id: FactionId, rules?: number) => rulesetFor(rules ?? CURRENT_RULESET_VERSION).FACTIONS[id].name.replace(/^The /, "");

/** What the host would have chosen to set this battle up. */
export function settingsOf(s: BalanceScenario): RealmArenaSettings {
    return {
        ...(s.team !== "realm" ? { factions: [s.team] } : {}),
        ...(s.fog ? { fog: true } : {}),
        ...(s.size !== "normal" ? { size: s.size } : {}),
        ...(s.rules !== undefined ? { rulesVersion: s.rules } : {}),
        coop: {
            enemy: s.enemy,
            ...(s.mission === "holdOut" ? { mission: "holdOut" as const } : {}),
            ...(s.mission === "holdOut" && s.map !== "gate" ? { map: s.map } : {}),
            ...(s.difficulty !== "normal" ? { difficulty: s.difficulty } : {}),
        },
    };
}

/**
 * Every roll from here on drawn from `seed` (mulberry32), so a battle with the
 * same seed rolls the same dice under any version of the rules. The engine
 * rolls through `crypto.getRandomValues` and nothing else (`randomInt`).
 */
export function seedRolls(seed: number): void {
    globalThis.crypto.getRandomValues = seededRandomValues(seed);
}

/** Whether a fighter is one of the team's characters: not a warband's, and not the Shrine, which the team defends but never musters. */
const isTeamCharacter = (fighter: Pick<Fighter, "owner">) => !isWarband(fighter.owner) && fighter.owner !== SHRINE_OWNER;

/** The seats of a team of `players`. */
const seatsFor = (players: number) => Array.from({ length: players }, (_, k) => `p${k + 1}`);

/**
 * One battle of `scenario`, fought to its end with every roll drawn from
 * `seed`: each player's turn is the planner's actions for the team until it
 * has none worth taking, as a warband's is, then End turn — which plays the
 * warband that follows it. The team plays `team`'s planner if given, and this
 * checkout's otherwise; the warbands always play this checkout's.
 */
export async function simulateBattle(scenario: BalanceScenario, seed: number, team?: TeamPlanner): Promise<BattleSample> {
    // The switch is the planner module's, so each worker (or a run in this process) sets its own before it plays.
    temperamentSwitch.on = scenario.temperaments !== "off";
    applyOverrides(scenario);
    const started = performance.now();
    const planner: Planner = team?.planner ?? { nextAction, turnMemo };
    seedRolls(seed);
    const players = seatsFor(scenario.players);
    const game = makeGame(players, {}, settingsOf(scenario));
    await musterAll(game);
    const rounds = battleRoundsOf(game.specificGameState);
    const byRound: RoundCount[] = [];
    const waves: number[] = [];
    const teamFielded = battleOf(game).fighters.filter(isTeamCharacter).length;
    const raiding = raids(scenario);

    for (let turn = 0; !game.complete; turn++) {
        if (turn > rounds * players.length * 2 + 10) throw new Error(`${scenarioKey(scenario)}, seed ${seed}: the battle outlasted its turn limit`);
        const player = game.currentTurn;
        const roundBefore = game.specificGameState.roundsPlayed;
        const memo = planner.turnMemo?.();
        // The team makes the rally's choice first, as the board asks it to (§39.4).
        if (owesRally(game.specificGameState, player)) {
            const choice = rallyChoiceFor(battleOf(game), players, player, scenario.rally);
            if (!(await play(game, actBy(player, choice))).outcome.validMove) throw new Error(`${scenarioKey(scenario)}, seed ${seed}: ${player}'s rally choice was refused`);
        }
        // Then the raiders go for the nests, and the planner plays whoever is left as the Shrine's guard.
        if (raiding) await raidTurn(game, player, typeof scenario.raid === "number" ? scenario.raid : DEFAULT_RAIDERS);
        const cap = ACTION_POINTS * battleOf(game).fighters.filter(fighter => fighter.owner === player && isStanding(fighter)).length;
        for (let step = 0; step < cap && !game.complete; step++) {
            const view = viewOf(battleOf(game), player);
            const action = planner.nextAction(raiding ? guardedView(view) : view, player, game.specificGameState.roundsPlayed + 1, undefined, memo);
            if (!action) break;
            if (!(await play(game, actBy(player, action))).outcome.validMove) break;
        }
        if (game.complete) break;
        const { outcome } = await play(game, endTurnBy(player));
        if (!outcome.validMove) throw new Error(`${scenarioKey(scenario)}, seed ${seed}: ${player}'s End turn was refused`);
        const roundAfter = game.specificGameState.roundsPlayed;
        if (roundAfter > roundBefore) {
            // Counted after the wave that lands as the next round begins, so a
            // round's enemy count includes the characters it brought.
            const fighters = battleOf(game).fighters.filter(isStanding);
            const teamStanding = fighters.filter(isTeamCharacter);
            byRound.push({ team: teamStanding.length, enemy: fighters.filter(fighter => isWarband(fighter.owner)).length, teamHp: teamStanding.reduce((sum, fighter) => sum + fighter.hp, 0) });
            if (scenario.mission === "holdOut" && waveArrives(roundAfter + 1, rounds)) waves.push(roundAfter + 1);
        }
    }

    const fighters = battleOf(game).fighters;
    const enemy = fighters.filter(fighter => isWarband(fighter.owner));
    const teamFighters = fighters.filter(isTeamCharacter);
    const shrine = shrineOf(battleOf(game));
    // The engine sets the stars on a win alone; a battle with a Shrine is one that is scored in stars, so a loss there earns none.
    const stars = game.specificGameState.stars ?? (shrine ? [] : undefined);
    const endedRound = Math.min(game.specificGameState.roundsPlayed + 1, rounds);
    const nests = warbandNests(battleOf(game).fighters, battleOf(game));
    return {
        scenario: scenarioKey(scenario) + (team ? ` · team plays ${team.label}` : ""),
        ...(team ? { teamPlanner: team.label } : {}),
        seed,
        won: game.endReason === "teamwin",
        detail: game.endDetail ?? "",
        endedRound,
        rounds,
        byRound,
        teamFielded,
        enemyFielded: enemy.length,
        teamDowned: teamFighters.filter(fighter => !isStanding(fighter)).length,
        enemyDowned: enemy.filter(fighter => !isStanding(fighter)).length,
        waves,
        ...(stars ? { stars: [...stars], ...(game.endReason === "teamwin" && nests.length > 0 && !nests.some(isStanding) ? { brokeRound: endedRound } : {}) } : {}),
        ...(shrine ? { shrineHp: Math.max(0, shrine.hp) } : {}),
        ms: Math.round(performance.now() - started),
    };
}

// ─── Statistics ─────────────────────────────────────────────────────────────

export interface ScenarioStats {
    scenario: string;
    /** The team's planner, when it isn't this checkout's. */
    teamPlanner?: string;
    battles: number;
    wins: number;
    /** The share won, and its 95% Wilson interval. */
    winRate: number;
    winLow: number;
    winHigh: number;
    rounds: number;
    /** The round each battle ended in. */
    endedMean: number;
    endedP10: number;
    endedMedian: number;
    endedP90: number;
    /** Of the battles lost, the round the team was overrun in, on average; undefined with none lost. */
    overrunMean?: number;
    /** For each round, the share of battles with the team still standing at its end. */
    survival: number[];
    /** For each round, the average team and enemy left standing at its end, over the battles still going: undefined once none is. */
    teamByRound: (number | undefined)[];
    enemyByRound: (number | undefined)[];
    teamFielded: number;
    enemyFielded: number;
    teamDowned: number;
    enemyDowned: number;
    /** Characters of the enemy downed for each of the team's lost: above 1 is the team trading well. */
    exchange: number;
    /** How often each ending's words came up, commonest first, with the round stripped from "overrun in round 6". */
    endings: { detail: string; count: number }[];
    msMean: number;
    /** Only for a scenario whose battles are scored in stars (a Hold Out against nests that produce the enemy); undefined otherwise. */
    stars?: StarStats;
}

/** A Hold Out's stars (realm-arena-hold-out.md §6, §7), added up over a scenario's battles. */
export interface StarStats {
    /** The share of battles earning at least 1, at least 2 and all 3 stars: a win is the first. */
    atLeast: [number, number, number];
    /** The 95% Wilson interval on each of those shares. */
    atLeastLow: [number, number, number];
    atLeastHigh: [number, number, number];
    /** For each star, the share of battles that earned it. */
    byStar: Record<HoldOutStar, number>;
    /** How many battles broke the Brood, and the round they broke it in, on average (undefined with none). */
    broken: number;
    brokeMean?: number;
    /** The Shrine's HP at the end, on average over the battles that had one; undefined with none. */
    shrineHpMean?: number;
}

const mean = (values: readonly number[]) => values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

/** The value `p` of the way through `values` (0 to 1), nearest rank, as the app takes every percentile (src/utils/performance.ts). */
export function percentile(values: readonly number[], p: number): number {
    return sortedPercentile([...values].sort((a, b) => a - b), p);
}

/** The 95% Wilson score interval for `wins` of `n`: honest at 0%, 100% and small samples, where ±2σ isn't. */
export function wilson(wins: number, n: number): { low: number; high: number } {
    if (n === 0) return { low: 0, high: 1 };
    const z = 1.96;
    const p = wins / n;
    const centre = p + z * z / (2 * n);
    const spread = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
    const denominator = 1 + z * z / n;
    return { low: Math.max(0, (centre - spread) / denominator), high: Math.min(1, (centre + spread) / denominator) };
}

/** The stars block of a scenario whose samples carry stars; undefined for one that doesn't (Hold the Centre, or older samples). */
function starStatsOf(samples: readonly BattleSample[]): StarStats | undefined {
    if (!samples.some(sample => sample.stars)) return undefined;
    const earned = (sample: BattleSample) => sample.stars?.length ?? 0;
    const counts = [1, 2, 3].map(least => samples.filter(sample => earned(sample) >= least).length);
    const intervals = counts.map(count => wilson(count, samples.length));
    const broke = samples.filter(sample => sample.brokeRound !== undefined);
    const shrines = samples.flatMap(sample => sample.shrineHp === undefined ? [] : [sample.shrineHp]);
    return {
        atLeast: counts.map(count => count / samples.length) as StarStats["atLeast"],
        atLeastLow: intervals.map(interval => interval.low) as StarStats["atLeastLow"],
        atLeastHigh: intervals.map(interval => interval.high) as StarStats["atLeastHigh"],
        byStar: Object.fromEntries(HOLD_OUT_STARS.map(star => [star, samples.filter(sample => sample.stars?.includes(star)).length / samples.length])) as Record<HoldOutStar, number>,
        broken: broke.length,
        brokeMean: broke.length > 0 ? mean(broke.map(sample => sample.brokeRound!)) : undefined,
        shrineHpMean: shrines.length > 0 ? mean(shrines) : undefined,
    };
}

/** One scenario's samples, added up. */
export function summarise(samples: readonly BattleSample[]): ScenarioStats {
    if (samples.length === 0) throw new Error("no battles to summarise");
    const rounds = Math.max(...samples.map(sample => sample.rounds));
    const wins = samples.filter(sample => sample.won).length;
    const { low, high } = wilson(wins, samples.length);
    const ended = samples.map(sample => sample.endedRound);
    const lost = samples.filter(sample => !sample.won);
    const perRound = (pick: (count: RoundCount) => number) => Array.from({ length: rounds }, (_, r) => {
        const going = samples.filter(sample => sample.byRound.length > r).map(sample => pick(sample.byRound[r]));
        return going.length === 0 ? undefined : mean(going);
    });
    const endings = new Map<string, number>();
    for (const { detail } of samples) {
        const kind = detail.replace(/ in round \d+/, "").replace(/, on \w+$/, "");
        endings.set(kind, (endings.get(kind) ?? 0) + 1);
    }
    const teamDowned = mean(samples.map(sample => sample.teamDowned));
    const enemyDowned = mean(samples.map(sample => sample.enemyDowned));
    return {
        scenario: samples[0].scenario,
        ...(samples[0].teamPlanner ? { teamPlanner: samples[0].teamPlanner } : {}),
        battles: samples.length,
        wins,
        winRate: wins / samples.length,
        winLow: low,
        winHigh: high,
        rounds,
        endedMean: mean(ended),
        endedP10: percentile(ended, 0.1),
        endedMedian: percentile(ended, 0.5),
        endedP90: percentile(ended, 0.9),
        overrunMean: lost.length > 0 ? mean(lost.map(sample => sample.endedRound)) : undefined,
        // A battle won early (the last wave beaten) counts as standing to the end.
        survival: Array.from({ length: rounds }, (_, r) => samples.filter(sample => sample.won || sample.byRound.length > r && sample.byRound[r].team > 0).length / samples.length),
        teamByRound: perRound(count => count.team),
        enemyByRound: perRound(count => count.enemy),
        teamFielded: mean(samples.map(sample => sample.teamFielded)),
        enemyFielded: mean(samples.map(sample => sample.enemyFielded)),
        teamDowned,
        enemyDowned,
        exchange: teamDowned === 0 ? Infinity : enemyDowned / teamDowned,
        endings: [...endings].map(([detail, count]) => ({ detail, count })).sort((a, b) => b.count - a.count),
        msMean: mean(samples.map(sample => sample.ms)),
        stars: starStatsOf(samples),
    };
}

/** Every scenario's samples summarised, in the order each first appears. */
export function summariseAll(samples: readonly BattleSample[]): ScenarioStats[] {
    const groups = new Map<string, BattleSample[]>();
    for (const sample of samples) groups.set(sample.scenario, [...groups.get(sample.scenario) ?? [], sample]);
    return [...groups.values()].map(summarise);
}

// ─── The report ─────────────────────────────────────────────────────────────

const pct = (value: number) => `${Math.round(value * 100)}%`;
const interval = (rate: number, low: number, high: number) => `${pct(rate)} (${pct(low)}–${pct(high)})`;
const one = (value: number | undefined) => value === undefined ? "—" : Number.isFinite(value) ? value.toFixed(1) : "∞";

/** The report as Markdown: an overview table, then each scenario round by round. Reads as plain text in a terminal too. */
export function formatReport(stats: readonly ScenarioStats[], heading = "Realm Arena balance"): string {
    const lines = [
        `## ${heading}`,
        "",
        "The computer's planner plays the team as well as the warbands, so read these as a floor and as a comparison between runs, not as a player's odds.",
        ...(stats.some(s => s.teamPlanner)
            ? ["", "Where a scenario says which planner the team plays, the warbands play this checkout's: a change to the planner shows as the warbands' alone."]
            : []),
        "",
        "| Scenario | Battles | Team wins (95% CI) | Ended in round: mean · p10 / median / p90 | Overrun, on average | Team fielded / lost | Enemy fielded / downed | Enemy downed per team loss |",
        "|---|---:|---|---|---:|---|---|---:|",
        ...stats.map(s => `| ${s.scenario} | ${s.battles} | ${pct(s.winRate)} (${pct(s.winLow)}–${pct(s.winHigh)}) | ${one(s.endedMean)} of ${s.rounds} · ${s.endedP10} / ${s.endedMedian} / ${s.endedP90} | ${s.overrunMean === undefined ? "—" : `round ${one(s.overrunMean)}`} | ${one(s.teamFielded)} / ${one(s.teamDowned)} | ${one(s.enemyFielded)} / ${one(s.enemyDowned)} | ${one(s.exchange)} |`),
    ];
    const starred = stats.filter(s => s.stars);
    if (starred.length > 0) {
        const [held, broke, unscathed] = HOLD_OUT_STARS.map(star => HOLD_OUT_STAR_INFO[star].name);
        lines.push(
            "",
            "### Stars (Normal targets §7: ★ 70–85%, ★★ 35–55%, ★★★ 10–25%)",
            "",
            "A win is the first star, so the ★ column is the win rate. The targets are for Normal; Easy and Hard each move them by about 15 points. The three star columns are the battles with at least that many stars; the next three are how often each star was earned.",
            "",
            `| Scenario | ★ | ★★ | ★★★ | ${held} | ${broke} | ${unscathed} | Brood broken (mean round) | Shrine HP at end |`,
            "|---|---|---|---|---:|---:|---:|---|---:|",
            ...starred.map(({ scenario, stars: t }) => `| ${scenario} | ${[0, 1, 2].map(k => interval(t!.atLeast[k], t!.atLeastLow[k], t!.atLeastHigh[k])).join(" | ")} | ${HOLD_OUT_STARS.map(star => pct(t!.byStar[star])).join(" | ")} | ${t!.broken === 0 ? "never" : `${t!.broken} (round ${one(t!.brokeMean)})`} | ${one(t!.shrineHpMean)} |`),
        );
    }
    for (const s of stats) {
        const rounds = Array.from({ length: s.rounds }, (_, r) => r);
        lines.push(
            "",
            `### ${s.scenario}`,
            "",
            `Endings: ${s.endings.map(({ detail, count }) => `${detail} ×${count}`).join(", ")}. About ${(s.msMean / 1000).toFixed(1)} s a battle.`,
            "",
            `| Round | ${rounds.map(r => r + 1).join(" | ")} |`,
            `|---|${rounds.map(() => "---:").join("|")}|`,
            `| Team still standing | ${s.survival.map(pct).join(" | ")} |`,
            `| Team characters left | ${s.teamByRound.map(one).join(" | ")} |`,
            `| Enemy characters left | ${s.enemyByRound.map(one).join(" | ")} |`,
        );
    }
    return lines.join("\n") + "\n";
}
