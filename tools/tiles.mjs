/**
 * Cuts OpenStreetMap features into small squares ("tiles") the ParkForesight app can load
 * one at a time. The app reads them in src/providers/openstreetmap/mapCopy.ts: a change to
 * the format needs a new folder (map/v2), because older app versions keep reading map/v1.
 */

/** Tiles per degree: each tile is 0.02° wide and tall, about 2 km. */
export const TILES_PER_DEGREE = 50;
/** Each tile also holds what lies just past its edges (60 m), so one tile answers for any pin in it. */
const MARGIN = { lat: 0.0006, lon: 0.0009 };

const ROADS = new Set(['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street', 'service', 'trunk']);
const NODE_SIGNS = new Set(['crossing', 'stop', 'traffic_signals']);
const LOT_TAGS = ['amenity', 'parking', 'name', 'access', 'fee', 'maxstay', 'opening_hours'];
const STREET_TAGS = ['highway', 'construction', 'public_transport', 'emergency', 'amenity'];
const isParkingKey = (key) => /^parking(:|$)/.test(key);

const isStop = (tags) => tags.highway === 'bus_stop' || tags.public_transport === 'platform';

/** The same features the app asks the live map servers for. */
export function isStreetFeature(type, tags) {
  return (
    Object.keys(tags).some(isParkingKey) ||
    Boolean(tags.construction) ||
    tags.highway === 'construction' ||
    isStop(tags) ||
    (type === 'node' && (tags.emergency === 'fire_hydrant' || NODE_SIGNS.has(tags.highway)))
  );
}

const pick = (tags, keep) => Object.fromEntries(Object.entries(tags).filter(([key]) => keep(key)).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Every line or ring of a GeoJSON geometry, as lists of [lon, lat]. */
function linesOf({ type, coordinates }) {
  if (type === 'Point') return [[coordinates]];
  if (type === 'LineString') return [coordinates];
  if (type === 'MultiLineString' || type === 'Polygon') return coordinates;
  if (type === 'MultiPolygon') return coordinates.flat();
  return [];
}

function boxOf(lines) {
  const box = { south: 90, west: 180, north: -90, east: -180 };
  for (const [lon, lat] of lines.flat()) {
    box.south = Math.min(box.south, lat);
    box.north = Math.max(box.north, lat);
    box.west = Math.min(box.west, lon);
    box.east = Math.max(box.east, lon);
  }
  return box;
}

/** Even-odd test over all rings: holes and separate parts both work. */
export function insideRings(rings, lon, lat) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const [ax, ay] = ring[i];
      const [bx, by] = ring[j];
      if (ay > lat !== by > lat && lon < ((bx - ax) * (lat - ay)) / (by - ay) + ax) inside = !inside;
    }
  }
  return inside;
}

/** Reads the border file (.poly) that comes with a map download. */
export function ringsFromPoly(text) {
  const rings = [];
  let ring;
  for (const line of text.split('\n').slice(1)) {
    const point = line.trim().split(/\s+/).map(Number);
    if (ring && point.length === 2 && point.every(Number.isFinite)) ring.push(point);
    else if (line.trim() === 'END') {
      if (ring?.length) rings.push(ring);
      ring = undefined;
    } else ring = [];
  }
  return rings;
}

export class TileSet {
  /** box: [south, west, north, east], the same box as the app's. border: rings the download covers. */
  constructor(box, border) {
    const [south, west, north, east] = box;
    this.tiles = new Map();
    this.counts = { features: 0, lots: 0, roads: 0 };
    for (let row = Math.floor(south * TILES_PER_DEGREE); row <= Math.floor(north * TILES_PER_DEGREE); row += 1) {
      for (let col = Math.floor(west * TILES_PER_DEGREE); col <= Math.floor(east * TILES_PER_DEGREE); col += 1) {
        // Only the part of the tile inside the city's box is ever asked for: that part must be complete.
        const lats = [Math.max(south, row / TILES_PER_DEGREE) - MARGIN.lat, Math.min(north, (row + 1) / TILES_PER_DEGREE) + MARGIN.lat];
        const lons = [Math.max(west, col / TILES_PER_DEGREE) - MARGIN.lon, Math.min(east, (col + 1) / TILES_PER_DEGREE) + MARGIN.lon];
        const middle = ([low, high]) => [low, (low + high) / 2, high];
        const complete = middle(lats).every((lat) => middle(lons).every((lon) => insideRings(border, lon, lat)));
        if (complete) this.tiles.set(`${row}_${col}`, { row, col, features: new Map(), lots: new Map(), roads: new Map() });
      }
    }
  }

  /** The tiles a box touches, edges included. */
  *touching({ south, west, north, east }) {
    for (let row = Math.floor((south - MARGIN.lat) * TILES_PER_DEGREE); row <= Math.floor((north + MARGIN.lat) * TILES_PER_DEGREE); row += 1) {
      for (let col = Math.floor((west - MARGIN.lon) * TILES_PER_DEGREE); col <= Math.floor((east + MARGIN.lon) * TILES_PER_DEGREE); col += 1) {
        const tile = this.tiles.get(`${row}_${col}`);
        if (tile) yield tile;
      }
    }
  }

  add({ geometry, properties }) {
    const { '@type': type, '@id': rawId, ...tags } = properties;
    const id = Number(rawId);
    const lines = linesOf(geometry);
    if (!lines.length || !Number.isFinite(id) || !['node', 'way', 'relation'].includes(type)) return;
    const key = `${type[0]}${id}`;
    const isArea = geometry.type.endsWith('Polygon');
    const box = boxOf(lines);

    if (isStreetFeature(type, tags)) {
      const center = { lat: (box.south + box.north) / 2, lon: (box.west + box.east) / 2 };
      const kept = pick(tags, (name) => isParkingKey(name) || STREET_TAGS.includes(name) || (name === 'name' && isStop(tags)));
      let added = false;
      for (const tile of this.touching({ south: center.lat, north: center.lat, west: center.lon, east: center.lon })) {
        added ||= !tile.features.has(key);
        // A closed way is exported twice, as a line and as an area, with the same points.
        tile.features.set(key, [key, ...offset(tile, [center.lon, center.lat]), kept, ...(type === 'node' ? [] : [lines.map((line) => flat(tile, line))])]);
      }
      if (added) this.counts.features += 1;
    }

    if (isArea && tags.amenity === 'parking') {
      const kept = pick(tags, (name) => LOT_TAGS.includes(name));
      let added = false;
      for (const tile of this.touching(box)) {
        added = true;
        tile.lots.set(key, [key, kept, lines.map((ring) => flat(tile, ring))]);
      }
      if (added) this.counts.lots += 1;
    }

    if (type === 'way' && ROADS.has(tags.highway) && geometry.type === 'LineString') {
      const reached = new Set();
      for (let index = 1; index < geometry.coordinates.length; index += 1) {
        for (const tile of this.touching(boxOf([geometry.coordinates.slice(index - 1, index + 1)]))) reached.add(tile);
      }
      for (const tile of reached) tile.roads.set(key, flat(tile, geometry.coordinates));
      if (reached.size) this.counts.roads += 1;
    }
  }

  /** [path, text] for every tile. Empty tiles are written too: "nothing mapped" differs from "not covered". */
  *files() {
    for (const [name, tile] of this.tiles) {
      yield [`spots/${name}.json`, `{"features":${list(tile.features)},"lots":${list(tile.lots)}}\n`];
      yield [`roads/${name}.json`, `{"ways":${list(tile.roads)}}\n`];
    }
  }
}

/** Whole ten-millionths of a degree from the tile's south-west corner: exact, and short to write. */
const offset = (tile, [lon, lat]) => [Math.round((lat - tile.row / TILES_PER_DEGREE) * 1e7), Math.round((lon - tile.col / TILES_PER_DEGREE) * 1e7)];
const flat = (tile, line) => line.flatMap((point) => offset(tile, point));

/** One item per line, always in the same order, so a weekly update only stores what changed. */
function list(items) {
  const order = { w: 0, r: 1, n: 2 };
  const keys = [...items.keys()].sort((a, b) => order[a[0]] - order[b[0]] || Number(a.slice(1)) - Number(b.slice(1)));
  return keys.length ? `[\n${keys.map((key) => JSON.stringify(items.get(key))).join(',\n')}\n]` : '[]';
}
