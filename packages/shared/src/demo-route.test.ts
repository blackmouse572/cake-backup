import { describe, expect, it } from "vitest";
import { besideRoute, fallbackStart, metresBetween, metresLeft, walkAlong, walkRoute } from "./demo-route";

const market = { lat: 10.7722, lng: 106.6983 };

const guesthouse = { lat: 10.7769, lng: 106.7009 };

describe("the demo's fake route", () => {
  it("walks from start to destination in the asked number of steps", () => {
    const { path, stops } = walkRoute(market, guesthouse, 20);
    expect(stops).toHaveLength(21);
    expect(path[stops[0]!]).toEqual(market);
    expect(metresBetween(path[stops[20]!]!, guesthouse)).toBeLessThan(1);
  });

  it("counts the metres left, which shrink step by step", () => {
    const { path, stops } = walkRoute(market, guesthouse, 20);
    expect(metresLeft(path, stops[0]!)).toBeGreaterThan(metresLeft(path, stops[10]!));
    expect(metresLeft(path, stops[20]!)).toBe(0);
  });

  it("puts an off-route point about 180 m to the side", () => {
    const { path, stops } = walkRoute(market, guesthouse, 20);
    expect(metresBetween(besideRoute(path, stops[5]!), path[stops[5]!]!)).toBeCloseTo(180, -1);
  });

  it("follows every bend of a road route and moves the same distance each step", () => {
    const road = [market, { lat: 10.7745, lng: 106.6983 }, { lat: 10.7745, lng: 106.7009 }, guesthouse];
    const { path, stops } = walkAlong(road, 12);
    const legs = stops.slice(1).map((stop, i) => metresLeft(path, stops[i]!) - metresLeft(path, stop));

    for (const corner of road) expect(path).toContainEqual(corner);
    expect(stops).toHaveLength(13);
    expect(Math.max(...legs) - Math.min(...legs)).toBeLessThan(0.01);
    expect(metresLeft(path, 0)).toBeCloseTo(metresLeft(road, 0), 6);
  });

  it("stands still on a route of one point", () => {
    expect(walkAlong([market], 4)).toEqual({ path: [market], stops: [0, 0, 0, 0, 0] });
  });

  it("starts 800 m away when the phone never reported", () => {
    expect(metresBetween(fallbackStart(guesthouse), guesthouse)).toBeCloseTo(800, -1);
  });
});
