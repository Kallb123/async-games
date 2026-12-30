// Realm Arena's battle record (docs/games/realm-arena.md §28): what every
// character did in a battle — the damage it dealt and took, who it downed,
// what it healed, how its shots went — and the score and each squad's health
// at the end of every battle round, for the result page.
//
// None of it is kept on the game as it's played. It's read off the events
// each command returned, by watching the game-end replay step by step
// (`replayTurnByTurn`, driven by `recordBattle` in recordBattle.ts from this
// game's GAME_RESULT_STATS entry in GameResultData.ts): every one of them is told by the log, which every
// player reads, so nothing here is a secret once the battle is over — the
// rolls behind a shot are never read, only whether it landed.
//
// Pure: it reads a step's command, its outcome and the state after it, and
// imports nothing server-only.

import { rulesetOf, type RulesContext } from "./rulesets";
import type { GameResultEvent } from "@/utils/apiModels/GameDataApi";
import type { IReplayStep } from "@/utils/games/replay";
import { factionById, type CharacterId } from "./characters";
import type { IRealmArenaSpecificGameState } from "./RealmArenaModels";
import { isRallyAction, type RallyChoice } from "./rally";
import { areaDamage, allied, battleRounds, BLAST_EVENT_KINDS, ENEMY_SIDE, isCombatant, isStanding, isStructure, isWarband, knockoutPoints, maxHpOf, nestsProduce, shrineOf, sideOf, spawnThemeOf, squadHp, TEAM_SIDE, waveArrives, waveThemeOf, warbandNests, type BattleEvent, type BattleState, type Fighter } from "./rules";

/** What one player's characters of one kind did in a battle, pooled as their mastery is (§23.1). */
export interface FightingRecord {
    /** HP taken off enemies, burning it set among it: never more than they had left. */
    dealt: number;
    /** HP taken off its own side — its squad or an ally's — by a blast landing on them (§29.6). */
    friendlyFire: number;
    /** HP taken off it, by anyone. */
    taken: number;
    /** HP given back, by a Heal, a Purify or a healing draught. */
    healed: number;
    /** Enemies it downed, and the points that scored (§13.7). */
    knockouts: number;
    knockoutPoints: number;
    /** Times it was downed. A character raised can be downed again. */
    downed: number;
    /** Shots it took, and how many of them hit or grazed. */
    shots: number;
    landed: number;
    /** Overwatch shots and guard strikes (§13.4). */
    reactions: number;
}

export const NO_RECORD: Readonly<FightingRecord> = {
    dealt: 0, friendlyFire: 0, taken: 0, healed: 0, knockouts: 0, knockoutPoints: 0, downed: 0, shots: 0, landed: 0, reactions: 0,
};

/** Every count a record keeps: the one list, which the result's schema is written from too. */
export const RECORD_KEYS = Object.keys(NO_RECORD) as (keyof FightingRecord)[];

/** Two records summed: a player's whole squad, or one kind of character across every squad. */
export function addRecords(a: Readonly<FightingRecord>, b: Readonly<FightingRecord>): FightingRecord {
    const sum = { ...NO_RECORD };
    for (const key of RECORD_KEYS) sum[key] = a[key] + b[key];
    return sum;
}

export interface FightingRow extends FightingRecord {
    userId: string;
    character: CharacterId;
}

/**
 * A battle's record, by column: a column a player, and in co-op one more for
 * the enemy (`ENEMY_SIDE`), its warbands added together (§29.6) — the team
 * reads its players one by one, and the enemy as the one squad it fights.
 */
export interface BattleRecord extends Partial<HoldOutRecord> {
    /** A row for every kind of character each column fought with, in seat order — the enemy last — and then the muster's. */
    fighting: FightingRow[];
    /** Each column's points from holding the centre; the rest of its score is knock-outs and assists. */
    centrePoints: Map<string, number>;
    /**
     * Each column's points from assists (§13.7). Absent on a result recorded
     * before them, and every column 0 in a battle that had none.
     */
    assistPoints: Map<string, number>;
    /** Each column's score at the end of every battle round. */
    pointsPerRound: Map<string, number>[];
    /** The HP each column had standing at the end of every battle round. */
    squadHpPerRound: Map<string, number>[];
    /** Every character downed, on its column's line, in the round it fell: `turnIndex` is that round's index. */
    losses: GameResultEvent[];
}

/**
 * One Hold Out wave (§30.10), the warbands' own muster the first: the round it
 * landed in, from 0 as `pointsPerRound` counts them, how many of the enemy it
 * brought onto the battlefield, and how many of the enemy each player downed
 * from then until the next wave landed.
 */
export interface WaveRecord {
    round: number;
    arrived: number;
    downed: Map<string, number>;
    /** The wave's theme (§39.6), for a faction whose waves have them: absent on the first, which is the muster, and on a result recorded before them. */
    name?: string;
    /**
     * What each player of the team chose as this wave landed (§39.4), in the
     * order they chose. Only in a battle whose rules make the rally a choice,
     * and absent on a result recorded before it; `character` is the one a
     * Reinforce brought back.
     */
    rallies?: RallyRecord[];
}

/** One player's rally choice, as a wave record keeps it (§39.4). */
export interface RallyRecord {
    seat: string;
    choice: RallyChoice;
    character?: CharacterId;
}

/**
 * What only a battle of Hold Out records (§30.10), absent from any other and
 * from a result recorded before it: its waves, how many characters each side
 * had standing at the end of every round, `TEAM_SIDE`'s and `ENEMY_SIDE`'s,
 * and how many rounds it was to last.
 */
export interface HoldOutRecord {
    waves: WaveRecord[];
    standingPerRound: Map<string, number>[];
    battleRounds: number;
    /**
     * Only in a battle whose nests produce the enemy every round
     * (realm-arena-hold-out.md §5.1): each of `waves` is a stage of the horde —
     * a theme, from the round it began — rather than a wave that landed.
     */
    produced?: true;
    /** The Shrine as the battle ended (§5.2), in that battle too. */
    shrine?: { hp: number; maxHp: number };
    /** The Brood's nests: how many stood at the end, of how many it had (§5.1), in that battle too. */
    nests?: { standing: number; total: number };
}

const keyOf = (userId: string, character: CharacterId) => `${userId}\u0000${character}`;

const copyOf = (records: ReadonlyMap<string, FightingRecord>) => new Map([...records].map(([key, record]) => [key, { ...record }]));

/**
 * Watches a battle's replay, a step at a time, and keeps its record. `seats`
 * is the turn order, and `sides` the battle's (`battleFrom`, §29.6): who is
 * whose ally, for friendly fire and knock-outs, and in co-op the warbands'
 * one column. Absent in a free-for-all. `rounds` is how long the battle lasts
 * (`battleRoundsOf`), which depends on more than the seats.
 *
 * Undo: the one thing an undoable action can add to a record is healing — it
 * hurts nobody and rolls nothing (docs/undo.md). So the recorder keeps the
 * records as they stood before each action the game's own undo stack still
 * holds, and puts them back when one is taken back.
 */
export function battleRecorder(seats: readonly string[], sides?: BattleState["sides"], rounds = battleRounds(seats.length), context?: RulesContext) {
    const { CHARACTERS } = rulesetOf(context);
    // The battle's own catalogue, so an elite (§39.5) has its row as the muster's characters do.
    // A structure (the Swarm's nest, §39.7) isn't a kind of character that fights, so has no row.
    const characterIds = (Object.keys(CHARACTERS) as CharacterId[]).filter(id => !CHARACTERS[id].structure);
    const lastRound = rounds - 1;
    const sided = { sides };
    /** The record's columns, and the one an owner's deeds go in. */
    const columns = sides ? [...seats, ENEMY_SIDE] : [...seats];
    const columnOf = (owner: string) => isWarband(owner) ? sideOf(sided, owner) : owner;
    /** Everyone who has been on the battlefield, kept after a dropped player's squad has left it. */
    const known = new Map<number, Pick<Fighter, "owner" | "character">>();
    /** Each one's HP, and who set it burning, after the last step. */
    let last = new Map<number, Pick<Fighter, "hp" | "burnedBy" | "effectSources">>();
    let records = new Map<string, FightingRecord>();
    let undoable: Map<string, FightingRecord>[] = [];
    const centrePoints = new Map(columns.map(column => [column, 0]));
    const assistPoints = new Map(columns.map(column => [column, 0]));
    const pointsPerRound: Map<string, number>[] = [];
    const squadHpPerRound: Map<string, number>[] = [];
    const losses: GameResultEvent[] = [];
    /** The battle round being played, from 0. */
    let round = 0;
    /** Whether it's a battle of Hold Out, which the first step of the battle says. */
    let holdOut = false;
    const waves: WaveRecord[] = [];
    const standingPerRound: Map<string, number>[] = [];
    /** The Shrine and the nests as the last step left them, in a battle whose nests produce the enemy (realm-arena-hold-out.md §5). */
    let produced = false;
    let shrine: HoldOutRecord["shrine"];
    let nests: HoldOutRecord["nests"];

    const recordOf = (id: number | undefined): FightingRecord | undefined => {
        const fighter = id === undefined ? undefined : known.get(id);
        if (!fighter) return undefined;
        const key = keyOf(columnOf(fighter.owner), fighter.character);
        const record = records.get(key) ?? { ...NO_RECORD };
        records.set(key, record);
        return record;
    };

    /**
     * Who has what HP, and who set each one burning, as one step goes. An End
     * turn holds the enemy's turn and the next player's start (§29.4), so a
     * fire can be lit and burn in one step. An effect is told straight after
     * the attack that put it on: `attacker` is whoever made the last attack.
     */
    const tallyFrom = () => ({
        hp: new Map([...last].map(([id, fighter]) => [id, fighter.hp])),
        burnedBy: new Map([...last].map(([id, fighter]) => [id, fighter.burnedBy])),
        effectSources: new Map([...last].map(([id, fighter]) => [id, { ...fighter.effectSources }])),
        attacker: undefined as number | undefined,
    });
    type StepTally = ReturnType<typeof tallyFrom>;

    const wound = (tally: StepTally, by: number | undefined, target: number, damage: number) => {
        const taken = Math.min(damage, tally.hp.get(target) ?? 0);
        tally.hp.set(target, (tally.hp.get(target) ?? 0) - taken);
        const victim = recordOf(target);
        if (victim) victim.taken += taken;
        const attacker = recordOf(by);
        if (!attacker) return;
        if (allied(sided, known.get(by!)?.owner, known.get(target)?.owner)) attacker.friendlyFire += taken;
        else attacker.dealt += taken;
    };

    /** A knock-out by an enemy: to the downer's record, and to the wave's tally when it downed one of the enemy that arrived. */
    const creditKnockout = (by: number, byOwner: string, fallen: Pick<Fighter, "owner" | "character">) => {
        const downer = recordOf(by)!;
        downer.knockouts += 1;
        downer.knockoutPoints += knockoutPoints(fallen.character, context);
        const wave = waves.at(-1);
        // A nest is no one of the enemy that arrived, so it isn't one the wave's players downed (§39.7).
        if (wave && isWarband(fallen.owner) && !isStructure(fallen, context)) wave.downed.set(byOwner, (wave.downed.get(byOwner) ?? 0) + 1);
    };

    const downed = (tally: StepTally, event: Extract<BattleEvent, { kind: "downed" }>) => {
        const fallen = known.get(event.fighter);
        if (!fallen) return;
        const record = recordOf(event.fighter)!;
        record.downed += 1;
        // A Bloater's Burst spends whatever it had left on itself (§31.2): taken, though nobody dealt it.
        const itself = event.by === event.fighter;
        if (itself) {
            record.taken += tally.hp.get(event.fighter) ?? 0;
            tally.hp.set(event.fighter, 0);
        }
        const by = itself ? undefined : known.get(event.by);
        const ally = allied(sided, by?.owner, fallen.owner);
        if (by && !ally) creditKnockout(event.by, by.owner, fallen);
        const whose = by?.owner === fallen.owner ? "its own" : ally ? "an allied" : "an enemy";
        const how = by ? ` by ${whose} ${CHARACTERS[by.character].name}` : "";
        losses.push({ turnIndex: round, icon: "knockout", title: `${CHARACTERS[fallen.character].name} downed${how}`, seriesKey: columnOf(fallen.owner) });
    };

    const blast = (tally: StepTally, event: Extract<BattleEvent, { targets: readonly number[] }>) => {
        for (const target of event.targets) wound(tally, event.fighter, target, areaDamage(event, target));
    };

    /** What each kind of event adds to the records. A kind with no entry adds nothing. */
    const RECORD: { [K in BattleEvent["kind"]]?: (tally: StepTally, event: BattleEvent & { kind: K }) => void } = {
        effect(tally, event) {
            const sources = tally.effectSources.get(event.fighter) ?? {};
            if (event.change === "cleared") delete sources[event.effect];
            else sources[event.effect] = tally.attacker;
            tally.effectSources.set(event.fighter, sources);
            if (event.effect === "burning") tally.burnedBy.set(event.fighter, event.change === "cleared" ? undefined : tally.attacker);
        },
        shot(tally, event) {
            const shooter = recordOf(event.fighter);
            if (shooter) {
                shooter.shots += 1;
                if (event.result !== "miss") shooter.landed += 1;
                if (event.reaction) shooter.reactions += 1;
            }
            wound(tally, event.fighter, event.target, event.damage);
        },
        struck(tally, event) {
            const striker = recordOf(event.fighter);
            if (striker && event.reaction) striker.reactions += 1;
            wound(tally, event.fighter, event.target, event.damage);
        },
        iceBall: blast,
        bile: blast,
        fireball: blast,
        dynamite: blast,
        thrown: blast,
        demolished: blast,
        burst: blast,
        // Credited to whoever set it alight, as its knock-out is (§20.2).
        burned: (tally, event) => wound(tally, event.effect ? tally.effectSources.get(event.fighter)?.[event.effect] : tally.burnedBy.get(event.fighter), event.fighter, event.damage),
        healed(tally, event) {
            const healer = recordOf(event.fighter);
            if (healer) healer.healed += event.hp;
            tally.hp.set(event.target, (tally.hp.get(event.target) ?? 0) + event.hp);
        },
        raised: (tally, event) => void tally.hp.set(event.target, event.hp),
        downed,
        scored(_, event) {
            const points = event.reason === "centre" ? centrePoints : event.reason === "assist" ? assistPoints : undefined;
            points?.set(columnOf(event.player), (points.get(columnOf(event.player)) ?? 0) + event.points);
        },
    };

    function tell(events: readonly BattleEvent[]) {
        const tally = tallyFrom();
        for (const event of events) {
            if ((event.kind === "shot" || event.kind === "struck" || BLAST_EVENT_KINDS.has(event.kind)) && "fighter" in event) tally.attacker = event.fighter;
            (RECORD[event.kind] as ((tally: StepTally, event: BattleEvent) => void) | undefined)?.(tally, event);
        }
    }

    /** A rally choice (§39.4), which belongs to the wave that landed before it. */
    const noteRally = (command: IReplayStep["command"]) => {
        const action = (command as { action?: unknown }).action;
        const wave = waves.at(-1);
        if (!isRallyAction(action) || !wave) return;
        const character = action.choice === "reinforce" && action.fighter !== undefined ? known.get(action.fighter)?.character : undefined;
        wave.rallies = [...wave.rallies ?? [], { seat: (command as { senderId: string }).senderId, choice: action.choice, ...(character ? { character } : {}) }];
    };

    /** A step's command and what it told, into the records: an undo puts them back as they stood before the action it took back. */
    const replay = (step: Pick<IReplayStep, "command" | "outcome">, gs: IRealmArenaSpecificGameState) => {
        const { className, id } = step.command as { className?: string; id?: string };
        if (className === "RealmArenaUndo") {
            records = undoable.pop() ?? records;
            return;
        }
        // Only an action can push the game's undo stack.
        const act = className === "RealmArenaAct";
        if (act) noteRally(step.command);
        const before = act ? copyOf(records) : undefined;
        tell((step.outcome as { events?: BattleEvent[] }).events ?? []);
        if (before && gs.undoAnchorId === id) undoable.push(before);
    };

    const startWave = (begun: number, name: string | undefined) => waves.push({ round: begun, arrived: 0, downed: new Map(), ...(name ? { name } : {}) });

    /**
     * A wave is every round it was due in that this step began, and brought
     * whoever of the enemy wasn't on the battlefield before.
     */
    const tallyWaves = (gs: IRealmArenaSpecificGameState, fighters: readonly Fighter[]) => {
        produced = nestsProduce(gs.coop?.mission, gs);
        // A new record starts as round `begun + 1` begins: with nests, each round the
        // horde's theme differs from the round before's (realm-arena-hold-out.md §5.1);
        // without, each round a wave is due (§39.6 names it by its theme).
        const faction = factionById(gs.coop?.enemy, gs);
        const nameOf = (index: number) => (produced ? spawnThemeOf(faction, index + 1, gs) : waveThemeOf(faction, index + 1))?.name;
        const starts = (begun: number) => produced ? nameOf(begun) !== nameOf(begun - 1) : waveArrives(begun + 1, lastRound + 1);
        if (waves.length === 0) startWave(0, produced ? nameOf(0) : undefined);
        for (let begun = round + 1; begun <= Math.min(gs.roundsPlayed, lastRound); begun++) if (starts(begun)) startWave(begun, nameOf(begun));
        // A hatchling (§39.5) stands up in the middle of a turn: nobody brought it as a wave.
        waves.at(-1)!.arrived += fighters.filter(fighter => isWarband(fighter.owner) && !known.has(fighter.id) && fighter.hatchedBy === undefined && !isStructure(fighter, context)).length;
    };

    /**
     * The round's points, squads' HP and who stands. A step counts towards the
     * round it began in: an End turn that closes a round, and any burning as
     * the next one begins, are that round's.
     */
    const tallyRound = (gs: IRealmArenaSpecificGameState, fighters: readonly Fighter[]) => {
        const index = Math.min(round, lastRound);
        // A round no step began in — passed round the table twice in one
        // hand-off — reads as the one before it.
        for (let skipped = pointsPerRound.length; skipped < index; skipped++) {
            pointsPerRound.push(pointsPerRound[skipped - 1]);
            squadHpPerRound.push(squadHpPerRound[skipped - 1]);
            if (holdOut) standingPerRound.push(standingPerRound[skipped - 1]);
        }
        const score = (column: string) => Object.entries(gs.scores ?? {}).reduce((sum, [owner, points]) => sum + (columnOf(owner) === column ? points : 0), 0);
        pointsPerRound[index] = new Map(columns.map(column => [column, score(column)]));
        // A dropped player's squad leaves the battlefield (§17.4 B2): their
        // line holds at what it had when they left, rather than reading as
        // wiped out — a squad that was keeps its fallen on the field.
        const ours = (column: string) => (fighter: Pick<Fighter, "owner">) => columnOf(fighter.owner) === column;
        const left = (column: string) => !fighters.some(ours(column)) && [...known.values()].some(ours(column));
        const before = squadHpPerRound[index] ?? squadHpPerRound[index - 1];
        squadHpPerRound[index] = new Map(columns.map(column => [column, left(column) ? before?.get(column) ?? 0
            : squadHp(fighters.filter(ours(column)), context).remaining]));
        if (holdOut) {
            const standing = (enemy: boolean) => fighters.filter(fighter => isCombatant(fighter, context) && isWarband(fighter.owner) === enemy).length;
            standingPerRound[index] = new Map([[TEAM_SIDE, standing(false)], [ENEMY_SIDE, standing(true)]]);
        }
    };

    /** The Shrine and the nests as this step left them. */
    const tallyNests = (gs: IRealmArenaSpecificGameState, fighters: readonly Fighter[]) => {
        const keep = shrineOf({ fighters });
        shrine = keep ? { hp: keep.hp, maxHp: maxHpOf(keep, context ?? gs) } : undefined;
        const brood = warbandNests(fighters, context);
        nests = { standing: brood.filter(isStanding).length, total: brood.length };
    };

    return {
        /** One step of the replay: its command and outcome, and the game's own state after it. */
        observe(step: Pick<IReplayStep, "command" | "outcome">, gs: IRealmArenaSpecificGameState): void {
            if (gs.phase !== "battle") return;
            replay(step, gs);
            // Whatever the game's stack has dropped since — its oldest, past
            // its depth, or all of it, on anything that can't be taken back
            // or a hand-off — can't be undone any more.
            undoable = undoable.slice(Math.max(0, undoable.length - (gs.undoStack ?? []).length));

            const fighters = gs.fighters ?? [];
            holdOut = gs.coop?.mission === "holdOut";
            if (holdOut) tallyWaves(gs, fighters);
            for (const fighter of fighters) {
                known.set(fighter.id, { owner: fighter.owner, character: fighter.character });
                // Starts its row, so a character that did nothing still has one.
                recordOf(fighter.id);
            }
            last = new Map(fighters.map(fighter => [fighter.id, { hp: fighter.hp, burnedBy: fighter.burnedBy, effectSources: fighter.effectSources }]));
            tallyRound(gs, fighters);
            if (produced) tallyNests(gs, fighters);
            round = gs.roundsPlayed;
        },

        result(): BattleRecord {
            return {
                fighting: columns.flatMap(userId => characterIds.flatMap(character => {
                    const record = records.get(keyOf(userId, character));
                    return record ? [{ userId, character, ...record }] : [];
                })),
                centrePoints: new Map(centrePoints),
                assistPoints: new Map(assistPoints),
                pointsPerRound: [...pointsPerRound],
                squadHpPerRound: [...squadHpPerRound],
                losses: [...losses],
                ...(holdOut ? {
                    waves: waves.map(wave => ({ ...wave, downed: new Map(wave.downed), ...(wave.rallies ? { rallies: wave.rallies.map(rally => ({ ...rally })) } : {}) })),
                    standingPerRound: [...standingPerRound],
                    battleRounds: lastRound + 1,
                    ...(produced ? { produced: true as const, ...(shrine ? { shrine: { ...shrine } } : {}), ...(nests ? { nests: { ...nests } } : {}) } : {}),
                } : {}),
            };
        },
    };
}
