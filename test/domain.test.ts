import { describe, expect, it } from "vitest";
import { addDays, diffDays, isPlausibleToday, isValidDate, isoWeek, localDate, monthRange } from "../src/domain/dates.js";
import { currentStreak, stepCoins, streakBonus } from "../src/domain/economy.js";

describe("dates", () => {
  it("validates calendar dates", () => {
    expect(isValidDate("2026-02-28")).toBe(true);
    expect(isValidDate("2026-02-30")).toBe(false);
    expect(isValidDate("26-02-01")).toBe(false);
  });

  it("adds days across month and year boundaries", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(diffDays("2026-12-30", "2027-01-02")).toBe(3);
  });

  it("computes ISO weeks Monday..Sunday", () => {
    expect(isoWeek("2026-12-06")).toEqual({ from: "2026-11-30", to: "2026-12-06" }); // Sunday
    expect(isoWeek("2026-11-30")).toEqual({ from: "2026-11-30", to: "2026-12-06" }); // Monday
  });

  it("computes month ranges", () => {
    expect(monthRange("2028-02-10")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
  });

  it("resolves local dates per time zone", () => {
    const now = new Date("2026-12-06T23:30:00Z");
    expect(localDate("UTC", now)).toBe("2026-12-06");
    expect(localDate("Europe/Moscow", now)).toBe("2026-12-07");
    expect(localDate("America/Los_Angeles", now)).toBe("2026-12-06");
  });

  it("accepts only plausible 'today' values", () => {
    const now = new Date("2026-12-06T12:00:00Z");
    expect(isPlausibleToday("2026-12-07", now)).toBe(true);
    expect(isPlausibleToday("2026-12-05", now)).toBe(true);
    expect(isPlausibleToday("2026-12-08", now)).toBe(false);
  });
});

describe("economy", () => {
  it("gives a coin per 1000 steps, capped", () => {
    expect(stepCoins(999)).toBe(0);
    expect(stepCoins(1000)).toBe(1);
    expect(stepCoins(7999)).toBe(7);
    expect(stepCoins(1_000_000)).toBe(50);
  });

  it("caps the streak bonus", () => {
    expect(streakBonus(1)).toBe(1);
    expect(streakBonus(7)).toBe(7);
    expect(streakBonus(30)).toBe(7);
  });

  it("counts a streak ending today or yesterday", () => {
    const days = ["2026-12-03", "2026-12-04", "2026-12-05"];
    expect(currentStreak(days, "2026-12-05", addDays)).toBe(3);
    expect(currentStreak(days, "2026-12-06", addDays)).toBe(3); // today not met yet
    expect(currentStreak(days, "2026-12-07", addDays)).toBe(0); // yesterday missed
  });
});
