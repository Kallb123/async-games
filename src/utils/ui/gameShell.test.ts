import { describe, expect, it, vi } from "vitest";
import { boardMenuOptions, boardSubtitle, coopEndLine, coopFinishMessage, winnerBanner, winnerLine } from "./gameShell";

describe("boardSubtitle", () => {
    const playing = (gs: { turn: string }) => `${gs.turn}'s move`;
    const abandoned = { subtitle: "Game ended" };

    it("says Loading… until the state arrives, whatever else is known", () => {
        expect(boardSubtitle(undefined, abandoned, "🏆 You won!", playing)).toBe("Loading…");
    });

    it("puts an abandoned game's ending before a played-out one's", () => {
        expect(boardSubtitle({ turn: "Ada" }, abandoned, "🏆 You won!", playing)).toBe("Game ended");
    });

    it("tells a finished game's ending, and otherwise the turn in hand", () => {
        expect(boardSubtitle({ turn: "Ada" }, null, "Ada won", playing)).toBe("Ada won");
        expect(boardSubtitle({ turn: "Ada" }, null, false, playing)).toBe("Ada's move");
    });

    it("reads null and undefined as not finished, like false", () => {
        expect(boardSubtitle({ turn: "Ada" }, null, null, playing)).toBe("Ada's move");
        expect(boardSubtitle({ turn: "Ada" }, null, undefined, playing)).toBe("Ada's move");
    });
});

describe("winnerLine", () => {
    it("names the winner, or congratulates the viewer in the game's own words", () => {
        expect(winnerLine(false, "Ada")).toBe("Ada won");
        expect(winnerLine(true, "Ada")).toBe("🏆 You won!");
        expect(winnerLine(true, "Ada", "🏆 You cracked it!")).toBe("🏆 You cracked it!");
    });
});

describe("winnerBanner", () => {
    it("names the winner, or congratulates the viewer in the game's own words", () => {
        expect(winnerBanner(false, "Ada")).toBe("Ada won! Better luck next time.");
        expect(winnerBanner(true, "Ada")).toBe("You won! 🎉");
        expect(winnerBanner(true, "Ada", "You cracked it! 🎉")).toBe("You cracked it! 🎉");
    });
});

describe("coopEndLine", () => {
    it("says the game's own win, or that the team lost", () => {
        expect(coopEndLine(true, "🎉 The team escaped!")).toBe("🎉 The team escaped!");
        expect(coopEndLine(false, "🎉 The team escaped!")).toBe("💀 The team lost");
    });
});

describe("coopFinishMessage", () => {
    const lost = { winner: "", endReason: "teamloss", endDetail: "the pier sank" } as const;

    it("tells a loss in the game's own words, falling back for a game that recorded none", () => {
        expect(coopFinishMessage(true, lost, "Escaped!", "Lost.")).toBe("Escaped!");
        expect(coopFinishMessage(false, lost, "Escaped!", "Lost.")).toBe("The team lost — the pier sank.");
        expect(coopFinishMessage(false, { ...lost, endDetail: undefined }, "Escaped!", "Lost.")).toBe("Lost.");
        expect(coopFinishMessage(false, null, "Escaped!", "Lost.")).toBe("Lost.");
    });
});

describe("boardMenuOptions", () => {
    const endGame = vi.fn();
    const recap = { hasRecap: true, reshow: vi.fn() };

    it("offers the last recap while there is one, and ending the game while it's going", () => {
        expect(boardMenuOptions(false, endGame, recap).map(option => option.key)).toEqual(["recap", "end"]);
        expect(boardMenuOptions(false, endGame, { ...recap, hasRecap: false }).map(option => option.key)).toEqual(["end"]);
        expect(boardMenuOptions(true, endGame, recap).map(option => option.key)).toEqual(["recap"]);
        expect(boardMenuOptions(false, endGame).map(option => option.key)).toEqual(["end"]);
    });

    it("wires each row to what it does", () => {
        const [again, end] = boardMenuOptions(false, endGame, recap);
        again.onClick();
        end.onClick();
        expect(recap.reshow).toHaveBeenCalledOnce();
        expect(endGame).toHaveBeenCalledOnce();
        expect(end.danger).toBe(true);
    });
});
