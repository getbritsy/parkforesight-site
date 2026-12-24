/**
 * Rebuilds the app's own copy of the map in map/v1 from free OpenStreetMap downloads.
 * Runs every week in GitHub Actions (.github/workflows/map.yml). Needs curl and osmium-tool.
 */
import { execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import { ringsFromPoly, TileSet } from './tiles.mjs';

const run = promisify(execFile);
const GEOFABRIK = 'https://download.geofabrik.de/north-america/us';
const BBBIKE = 'https://download.bbbike.org/osm/bbbike';

/** The same boxes as the app's: CITY_SOURCES and MIAMI_DADE_BOX in UsOfficialParkingProvider.ts. */
const CITIES = [
  { name: 'Miami-Dade', box: [25.13, -80.88, 25.98, -80.11], map: `${GEOFABRIK}/florida-latest.osm.pbf`, border: `${GEOFABRIK}/florida.poly` },
  { name: 'Los Angeles', box: [33.7, -118.67, 34.34, -118.15], map: `${GEOFABRIK}/california/socal-latest.osm.pbf`, border: `${GEOFABRIK}/california/socal.poly` },
  { name: 'New York City', box: [40.49, -74.27, 40.92, -73.68], map: `${BBBIKE}/NewYork/NewYork.osm.pbf`, border: `${BBBIKE}/NewYork/NewYork.poly` },
  { name: 'Chicago', box: [41.643, -87.94, 42.03, -87.52], map: `${BBBIKE}/Chicago/Chicago.osm.pbf`, border: `${BBBIKE}/Chicago/Chicago.poly` },
  { name: 'San Francisco', box: [37.7, -122.52, 37.84, -122.35], map: `${BBBIKE}/SanFrancisco/SanFrancisco.osm.pbf`, border: `${BBBIKE}/SanFrancisco/SanFrancisco.poly` },
  { name: 'Seattle', box: [47.48, -122.44, 47.74, -122.22], map: `${BBBIKE}/Seattle/Seattle.osm.pbf`, border: `${BBBIKE}/Seattle/Seattle.poly` },
  { name: 'Washington, DC', box: [38.79, -77.12, 39.0, -76.9], map: `${BBBIKE}/WashingtonDC/WashingtonDC.osm.pbf`, border: `${BBBIKE}/WashingtonDC/WashingtonDC.poly` },
];

const FILTER = [
  'nwr/parking', 'nwr/parking:*', 'nwr/amenity=parking', 'nwr/construction', 'nwr/highway=construction,bus_stop', 'nwr/public_transport=platform',
  'n/emergency=fire_hydrant', 'n/highway=crossing,stop,traffic_signals',
  'w/highway=primary,secondary,tertiary,residential,unclassified,living_street,service,trunk',
];

const MAP_FOLDER = path.resolve('map/v1');
const INDEX = path.join(MAP_FOLDER, 'index.json');

async function build(city, work) {
  const file = (name) => path.join(work, `${city.name.replaceAll(/\W/g, '')}-${name}`);
  const [south, west, north, east] = city.box;
  await run('curl', ['-fsSL', '--retry', '4', '--retry-delay', '20', '--max-time', '900', '-o', file('border.poly'), city.border, '-o', file('all.pbf'), city.map]);
  // A little more than the box, so everything near its edges is whole.
  await run('osmium', ['extract', '-s', 'smart', '-b', `${west - 0.05},${south - 0.05},${east + 0.05},${north + 0.05}`, '-o', file('box.pbf'), file('all.pbf')]);
  await rm(file('all.pbf'));
  await run('osmium', ['tags-filter', '-o', file('kept.pbf'), file('box.pbf'), ...FILTER]);
  await run('osmium', ['export', '-a', 'type,id', '-f', 'geojsonseq', '-x', 'print_record_separator=false', '-o', file('kept.geojsonseq'), file('kept.pbf')]);

  const tiles = new TileSet(city.box, ringsFromPoly(await readFile(file('border.poly'), 'utf8')));
  for await (const line of createInterface({ input: createReadStream(file('kept.geojsonseq')), crlfDelay: Infinity })) {
    if (line.trim()) tiles.add(JSON.parse(line));
  }
  return tiles;
}

/** A broken or half-empty download must never replace a good map. */
function check(name, counts, before) {
  for (const [kind, count] of Object.entries(counts)) {
    if (!count) throw new Error(`${name}: no ${kind} at all`);
    if (before && count < before[kind] * 0.8) throw new Error(`${name}: only ${count} ${kind}, ${before[kind]} last time`);
  }
}

const before = existsSync(INDEX) ? JSON.parse(await readFile(INDEX, 'utf8')) : { cities: {} };
const work = await mkdtemp(path.join(tmpdir(), 'map-'));
const fresh = path.join(path.dirname(MAP_FOLDER), 'v1-new');
await rm(fresh, { recursive: true, force: true });
await mkdir(path.join(fresh, 'spots'), { recursive: true });
await mkdir(path.join(fresh, 'roads'), { recursive: true });

const cities = {};
for (const city of CITIES) {
  const startedAt = Date.now();
  const tiles = await build(city, work);
  check(city.name, tiles.counts, before.cities[city.name]);
  let bytes = 0;
  for (const [name, text] of tiles.files()) {
    bytes += text.length;
    await writeFile(path.join(fresh, name), text);
  }
  cities[city.name] = { tiles: tiles.tiles.size, ...tiles.counts };
  console.log(city.name, JSON.stringify(cities[city.name]), `${(bytes / 1e6).toFixed(1)} MB`, `${Math.round((Date.now() - startedAt) / 1000)} s`);
}

await writeFile(
  path.join(fresh, 'index.json'),
  `${JSON.stringify({ made: new Date().toISOString().slice(0, 10), license: '© OpenStreetMap contributors, ODbL 1.0, https://www.openstreetmap.org/copyright', cities }, null, 1)}\n`,
);
await rm(MAP_FOLDER, { recursive: true, force: true });
await rename(fresh, MAP_FOLDER);
await rm(work, { recursive: true, force: true });
