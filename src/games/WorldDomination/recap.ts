import type { IRecapAdapter, IGameEvent, IRecapSummary, IRecapTip } from "@/utils/games/recap";
import type { ITurnSnapshot } from "@/utils/games/replay";
import { eventsByCommand, recapStep, type RecapStep } from "@/utils/games/recapEvents";
import type { IGameCommand, ICommandOutcome } from "@/utils/apiModels/GameLogic";
import type { IWorldDominationSpecificGameStateResponse, IWorldDominationPlayerStateResponse } from "./apiModels";
import { TERRITORIES, CONTINENTS, CONTINENT_ORDER } from "./board";

type WDState = IWorldDominationSpecificGameStateResponse;

// Finds a player's response-shaped state by their Clerk userId
function playerByUserId(
	state: WDState | undefined,
	userId: string
): IWorldDominationPlayerStateResponse | undefined {
	if (!state?.playerStates) return undefined;
	return Object.values(state.playerStates).find((p) => p.userId === userId);
}

// Get territory name by id
function territoryName(id: number): string {
	return TERRITORIES[id]?.name ?? `Territory ${id}`;
}

// A wd_battle/wd_occupy event carries a bit of extra bookkeeping — beyond the
// generic IGameEvent shape — so postProcess can recognise a conquest and its
// immediately-following occupation as one logical action and fold them
// together. Stripped back out before the events are returned to callers.
interface IWDConquestMeta {
	conquestTerritoryId?: number;
	conquestEliminated?: string | null;
}
type WDEvent = IGameEvent & IWDConquestMeta;

// The response labels territory owners by their stable userId; resolve one to a
// display name through the playerStates the same snapshot carries.
function usernameForId(state: WDState | undefined, userId: string | null | undefined): string | undefined {
	if (!userId || !state?.playerStates) return undefined;
	return Object.values(state.playerStates).find(p => p.userId === userId)?.username;
}

// Count owned territories in a continent
function countOwnedInContinent(state: WDState | undefined, userId: string, continentId: string): number {
	if (!state?.territories) return 0;
	let count = 0;
	TERRITORIES.forEach((t) => {
		if (t.continentId === continentId && state.territories[t.id]?.owner === userId) {
			count++;
		}
	});
	return count;
}

type WDStep = RecapStep<WDState>;

/** "1 army" / "3 armies". */
const armies = (n: number) => `${n} armie${n === 1 ? "" : "s"}`;

// Armies deployed (includes setup placements and reinforcements).
function deployEvents({ prevState, nextState, command, name, base }: WDStep): IGameEvent[] {
	const deployData = command as unknown as { territoryId: number; armies: number };
	const territory = TERRITORIES[deployData.territoryId];
	const prevArmies = prevState.territories?.[deployData.territoryId]?.armies ?? 0;
	const newArmies = nextState.territories?.[deployData.territoryId]?.armies ?? 0;
	const deployed = newArmies - prevArmies;
	if (deployed <= 0) return [];
	return [{
		...base,
		type: "wd_deploy",
		glyph: "◆",
		title: `${name} deployed ${armies(deployed)}`,
		detail: `${territory?.name ?? `Territory ${deployData.territoryId}`} now has ${newArmies}`,
	}];
}

// Card set cashed in for armies bonus.
function cashInEvents({ nextState, command, name, base }: WDStep): IGameEvent[] {
	const cardData = command as unknown as { cardSetBonus: number };
	const me = playerByUserId(nextState, command.senderId);
	return [{
		...base,
		type: "wd_cards",
		glyph: "🃏",
		title: `${name} cashed in a card set`,
		detail: me ? `+${cardData.cardSetBonus} armies · ${me.cardCount} card${me.cardCount === 1 ? "" : "s"} left` : `+${cardData.cardSetBonus} armies`,
	}];
}

// Battle / attack.
function attackEvents({ prevState, nextState, command, name, base }: WDStep): IGameEvent[] {
	const attackData = command as unknown as { fromTerritoryId: number; toTerritoryId: number; attackingDice: number };
	const lastBattle = nextState.lastBattle;
	if (!lastBattle) return [];
	// The defender must be read from the *pre*-attack snapshot: on a
	// conquest the command hands the territory's owner field to the
	// attacker, so reading it from nextState would silently name the
	// attacker as their own defender.
	const defender = prevState.territories?.[attackData.toTerritoryId]?.owner;
	const defenderName = usernameForId(prevState, defender) ?? usernameForId(nextState, defender);
	const conquered = lastBattle.conquered;
	const fromName = territoryName(attackData.fromTerritoryId);
	const toName = territoryName(attackData.toTerritoryId);
	// Named explicitly rather than "you" — the recap is read by every
	// player, not just the attacker, so "you" would misname whoever's
	// actually viewing it.
	const detail = `${fromName} → ${toName} · ${name} lost ${lastBattle.attackerLosses ?? 0}, ${defenderName ?? "defender"} lost ${lastBattle.defenderLosses ?? 0}`;
	const eliminatedName = usernameForId(nextState, lastBattle.defenderEliminated) ?? usernameForId(prevState, lastBattle.defenderEliminated);
	const eliminated = lastBattle.defenderEliminated ? " and eliminated " + (eliminatedName ?? "a player") : "";
	const event: WDEvent = {
		...base,
		// A conquering attack gets its own type (mirrors dc_roll/dc_reroll
		// in DiceCities/recap.ts) so summarize and postProcess can key off
		// it directly instead of sniffing the title text.
		type: conquered ? "wd_conquest" : "wd_battle",
		glyph: conquered ? "⚔️" : "🗡️",
		title: conquered ? `${name} conquered ${toName}${eliminated}` : `${name} attacked ${toName} from ${fromName}`,
		detail,
		affectedIds: defender ? [defender] : undefined,
	};
	// Tagged only on a conquest, so postProcess can recognise the occupy
	// command that must immediately follow it (the game blocks every
	// other command until that occupation resolves) and merge the two.
	if (conquered) {
		event.conquestTerritoryId = attackData.toTerritoryId;
		event.conquestEliminated = eliminatedName ?? null;
	}
	return [event];
}

// The command itself only carries the army count moved in — the
// territory being occupied lives in pendingOccupation, which the
// command clears on execution, so it has to be read from the
// *pre*-command snapshot, not from the command or the post-state.
function occupyEvents({ prevState, command, name, base }: WDStep): IGameEvent[] {
	const occupyData = command as unknown as { armies: number };
	const territoryId = prevState.pendingOccupation?.toTerritoryId;
	const event: WDEvent = {
		...base,
		type: "wd_occupy",
		glyph: "🚩",
		title: `${name} occupied ${territoryId !== undefined ? territoryName(territoryId) : "a territory"}`,
		detail: `${armies(occupyData.armies)} moved in`,
	};
	event.conquestTerritoryId = territoryId;
	return [event];
}

// Territory fortify (moving armies between own territories).
function fortifyEvents({ command, name, base }: WDStep): IGameEvent[] {
	const fortifyData = command as unknown as { fromTerritoryId: number; toTerritoryId: number; armies: number };
	return [{
		...base,
		type: "wd_fortify",
		glyph: "🛡️",
		title: `${name} fortified ${territoryName(fortifyData.toTerritoryId)}`,
		detail: `${armies(fortifyData.armies)} from ${territoryName(fortifyData.fromTerritoryId)}`,
	}];
}

// Ending the attack phase, skipping a fortify and a plain end turn are
// plumbing, not recap events: the card draw a turn's end can bring is
// added from the state delta (`drawEvents`).
const BY_COMMAND: Readonly<Record<string, (step: WDStep) => IGameEvent[]>> = {
	WorldDominationDeployArmies: deployEvents,
	WorldDominationCashInCards: cashInEvents,
	WorldDominationAttack: attackEvents,
	WorldDominationOccupyTerritory: occupyEvents,
	WorldDominationFortify: fortifyEvents,
};

// The commands that close a turn, and so can draw a card: the hold a fortify
// or a skipped fortify opens is closed by WorldDominationEndTurn
// (docs/undo.md §5), and a game recorded before the hold drew it on the
// fortify or the otherwise-silent Skip Fortify itself.
const ENDS_TURN = new Set(["WorldDominationEndTurn", "WorldDominationFortify", "WorldDominationSkipFortify"]);

// Ending a turn is normally just plumbing and earns no recap row. A player
// who conquered this turn does receive a card, though, which is a result the
// table can see in their public hand count and is worth carrying into the
// recap (and therefore the turn notification). A fortify taken back never
// drew one: the shared recap engine drops it and its undo together.
function drawEvents({ prevState, nextState, command, name, base }: WDStep): IGameEvent[] {
	if (!ENDS_TURN.has(command.className)) return [];
	const cardsBefore = playerByUserId(prevState, command.senderId)?.cardCount ?? 0;
	const cardsAfter = playerByUserId(nextState, command.senderId)?.cardCount ?? 0;
	if (cardsAfter <= cardsBefore) return [];
	return [{
		...base,
		id: `${command.id}:draw`,
		type: "wd_draw",
		glyph: "🃏",
		title: `${name} drew a World Domination card`,
		detail: `${cardsAfter} card${cardsAfter === 1 ? "" : "s"} in hand`,
	}];
}

// Turns one replayed World Domination command into zero or more recap events.
// Focus on the meaningful beats: deployments, attacks (battles), card cashing, and fortifies.
function toEvents(prev: ITurnSnapshot, next: ITurnSnapshot, command: IGameCommand, outcome: ICommandOutcome): IGameEvent[] {
	const step = recapStep<WDState>(prev, next, command, outcome);
	return [...eventsByCommand(step, BY_COMMAND), ...drawEvents(step)];
}

// A conquest and its occupation are one logical action split across two
// commands (attack conquers → pendingOccupation → occupy moves armies in),
// and the game blocks every other command in between, so a wd_occupy always
// immediately follows the wd_battle that set up its territory. Fold the pair
// into one row rather than showing "occupied Territory <n>" as its own beat —
// this also fixes that row's territory name, which the occupy command itself
// has no way to carry (see the toEvents case above).
function postProcess(events: IGameEvent[]): IGameEvent[] {
	const merged: WDEvent[] = [];
	for (const raw of events) {
		const event = raw as WDEvent;
		const prev = merged[merged.length - 1];

		if (
			event.type === "wd_occupy" &&
			prev?.type === "wd_conquest" &&
			prev.actorId === event.actorId &&
			prev.conquestTerritoryId !== undefined &&
			prev.conquestTerritoryId === event.conquestTerritoryId
		) {
			const territoryLabel = territoryName(prev.conquestTerritoryId);
			const eliminatedPart = prev.conquestEliminated ? `, eliminating ${prev.conquestEliminated},` : "";
			const armiesPart = event.detail?.replace(/ moved in$/, "") ?? "some armies";
			merged[merged.length - 1] = {
				...prev,
				title: `${prev.actorUsername} conquered ${territoryLabel}${eliminatedPart} and moved in ${armiesPart}`,
			};
			continue;
		}

		merged.push(event);
	}

	return merged.map(({ conquestTerritoryId, conquestEliminated, ...rest }) => rest);
}

function summarize(events: IGameEvent[], forUserId: string): IRecapSummary {
	// wd_battle is a non-conquering attack; a conquering one is its own
	// wd_conquest type (see toEvents) so this doesn't need to inspect titles.
	const battles = events.filter((e) => e.type === "wd_battle").length;
	const deployments = events.filter((e) => e.type === "wd_deploy").length;
	const conquered = events.filter((e) => e.type === "wd_conquest").length;
	const fortifies = events.filter((e) => e.type === "wd_fortify").length;
	const cardsCashed = events.filter((e) => e.type === "wd_cards").length;
	const cardsDrawn = events.filter((e) => e.type === "wd_draw").length;

	let tail = ".";
	if (conquered > 0) {
		tail = conquered > 1
			? " — and there's been some serious conquering."
			: " — a territory changed hands.";
	} else if (battles > 0) {
		tail = " — the battle lines were drawn.";
	} else if (cardsCashed > 0) {
		tail = " — someone cashed in cards for reinforcements.";
	} else if (cardsDrawn > 0) {
		tail = " — a conquest paid out a card.";
	} else if (deployments > 0) {
		tail = " — armies were positioned.";
	}

	const totalTurns = deployments + battles + conquered + fortifies + cardsCashed + cardsDrawn;

	return {
		headline: "Your move 👋",
		subline: `${totalTurns} action${totalTurns === 1 ? "" : "s"} happened while you were away${tail}`,
	};
}

// Strategic tip: suggest next move based on board state
function tip(liveState: unknown, forUserId: string): IRecapTip | null {
	const state = liveState as WDState | undefined;
	const me = playerByUserId(state, forUserId);
	if (!me) return null;

	// Check if we're close to a continent bonus
	let closestContinent: { id: string; needed: number; bonus: number } | null = null;
	for (const continentId of CONTINENT_ORDER) {
		const continent = CONTINENTS[continentId];
		const ownedCount = countOwnedInContinent(state, me.userId, continentId);
		const territoryCount = TERRITORIES.filter((t) => t.continentId === continentId).length;
		const needed = territoryCount - ownedCount;

		if (needed > 0 && needed <= 3 && (closestContinent === null || needed < closestContinent.needed)) {
			closestContinent = { id: continentId, needed, bonus: continent.bonus };
		}
	}

	// Suggest based on what's closest
	if (closestContinent) {
		const continent = CONTINENTS[closestContinent.id as import("./board").WorldDominationContinentId];
		return {
			glyph: "🗺️",
			text: `You're ${closestContinent.needed} territory(ies) away from controlling ${continent.name} — worth ${closestContinent.bonus} armies.`,
		};
	}

	// General tip
	const cardCount = me.cardCount;
	if (cardCount >= 3) {
		return {
			glyph: "🃏",
			text: `You have ${cardCount} territory cards — enough to cash in for reinforcements.`,
		};
	}

	return null;
}

// Registered by the recap engine (src/utils/games/recap.ts)
export const worldDominationRecapAdapter: IRecapAdapter = {
	className: "WorldDominationGameType",
	toEvents,
	postProcess,
	summarize,
	tip,
};
