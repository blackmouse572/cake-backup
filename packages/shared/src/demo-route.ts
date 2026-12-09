import type { LatLng } from "./journey";

/**
 * The hackathon demo's fake route: the dashboard walks the traveller from
 * where their phone first reported to their destination, so the demo works
 * indoors and on an emulator whose GPS can't move.
 */

const EARTH_RADIUS_M = 6_371_000;

const DEG = Math.PI / 180;

/** How far the traveller strays when the dashboard sends them off route. */
export const OFF_ROUTE_M = 180;

/** Great-circle distance in metres. */
export function metresBetween(a: LatLng, b: LatLng): number {
  const dLat = (b.lat - a.lat) * DEG;
  const dLng = (b.lng - a.lng) * DEG;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * DEG) * Math.cos(b.lat * DEG) * Math.sin(dLng / 2) ** 2;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/**
 * The fake route as the dashboard walks it: `path` is the whole line to draw
 * (road bends included) and `stops` are the indexes into `path` where the
 * traveller stands after each step, evenly spaced by distance. The first stop
 * is the path's start and the last its end.
 */
export interface DemoWalk {
  path: LatLng[];
  stops: number[];
}

/**
 * Splits `path` into `steps` equal lengths, adding a point to the path at
 * every step that falls between two of its points, so the walk follows every
 * bend of the road and still moves the same distance each step.
 */
export function walkAlong(path: LatLng[], steps: number): DemoWalk {
  const count = Math.max(1, Math.round(steps));
  const total = metresLeft(path, 0);

  if (path.length < 2 || total === 0) {
    const only = path[0] ?? { lat: 0, lng: 0 };

    return { path: [only], stops: Array.from({ length: count + 1 }, () => 0) };
  }

  const out: LatLng[] = [path[0]!];
  const stops = [0];
  let walked = 0;
  let next = 1;

  for (let i = 0; i < path.length - 1; i += 1) {
    const a = path[i]!;
    const b = path[i + 1]!;
    const length = metresBetween(a, b);

    // Every step that ends on this piece of road, before its far end.
    while (next < count && (total * next) / count < walked + length) {
      const f = ((total * next) / count - walked) / length;
      out.push(between(a, b, f));
      stops.push(out.length - 1);
      next += 1;
    }

    out.push(b);
    walked += length;
  }

  stops.push(out.length - 1);

  return { path: out, stops };
}

/**
 * A walk from `start` to `end` turning one corner like a street walk: along
 * the latitude first, then the longitude. For when no road route is known.
 */
export function walkRoute(start: LatLng, end: LatLng, steps: number): DemoWalk {
  return walkAlong([start, { lat: end.lat, lng: start.lng }, end], steps);
}

/** Metres still to walk from point `index` of the route to its end. */
export function metresLeft(route: LatLng[], index: number): number {
  let sum = 0;

  for (let i = Math.max(0, index); i < route.length - 1; i += 1) sum += metresBetween(route[i]!, route[i + 1]!);

  return sum;
}

/** A point `metres` to the side of the route at `index`, for "go off route". */
export function besideRoute(route: LatLng[], index: number, metres = OFF_ROUTE_M): LatLng {
  const here = route[Math.min(Math.max(0, index), route.length - 1)]!;
  const next = route[Math.min(index + 1, route.length - 1)]!;
  const heading = Math.atan2(next.lng - here.lng, next.lat - here.lat);
  const side = heading + Math.PI / 2;
  const dLat = (metres * Math.cos(side)) / (EARTH_RADIUS_M * DEG);
  const dLng = (metres * Math.sin(side)) / (EARTH_RADIUS_M * DEG * Math.cos(here.lat * DEG));

  return { lat: here.lat + dLat, lng: here.lng + dLng };
}

/** Where the walk starts when the phone never reported: this far south-west of the destination. */
export function fallbackStart(end: LatLng, metres = 800): LatLng {
  const d = metres / Math.SQRT2 / (EARTH_RADIUS_M * DEG);

  return { lat: end.lat - d, lng: end.lng - d / Math.cos(end.lat * DEG) };
}

function between(a: LatLng, b: LatLng, f: number): LatLng {
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
}
