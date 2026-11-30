import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { feature, mesh } from 'topojson-client';
import { buildBasemapGeometry } from '../src/components/map/basemapGeometry.js';

const atlas = JSON.parse(readFileSync(new URL('../node_modules/world-atlas/countries-110m.json', import.meta.url)));
const countries = feature(atlas, atlas.objects.countries);
const polygons = ({ geometry }) => geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
const rings = country => polygons(country).flat();
const jumps = ring => ring.slice(1).filter(([lon], i) => Math.abs(lon - ring[i][0]) > 180);
const findCountry = (collection, id) => collection.features.find(country => country.id === id);

test('Fiji and Russia retain all islands and continuous coastlines across the dateline', () => {
  const { land, coast } = buildBasemapGeometry(countries);
  for (const [id, rawJumps] of [['242', 2], ['643', 4]]) {
    const original = findCountry(countries, id);
    const corrected = findCountry(land, id);
    assert.equal(rings(original).flatMap(jumps).length, rawJumps);
    assert.equal(rings(corrected).flatMap(jumps).length, 0, original.properties.name);
    assert.deepEqual(polygons(corrected).map(polygon => polygon.length), polygons(original).map(polygon => polygon.length));
    for (const [i, rawRing] of rings(original).entries()) {
      const fixedRing = rings(corrected)[i];
      assert.deepEqual(fixedRing[0], fixedRing.at(-1));
      assert.ok(rawRing.every(([lon, lat]) => fixedRing.some(([x, y]) => y === lat && (x - lon) % 360 === 0)));
      assert.ok(coast.coordinates.some(line => line === fixedRing));
    }
  }
});

test('Antarctica fills to the pole and strokes its original coastline', () => {
  const { land, coast } = buildBasemapGeometry(countries);
  const originalRing = rings(findCountry(countries, '010')).find(ring => jumps(ring).length);
  const filled = rings(findCountry(land, '010')).find(ring => ring.some(([, lat]) => lat === -90));

  assert.ok(filled, 'mainland Antarctica has a polar fill closure');
  assert.deepEqual(filled[0], filled.at(-1));
  assert.deepEqual(jumps(filled), []);
  const shore = coast.coordinates.find(line =>
    line[0][0] === originalRing[0][0] && line[0][1] === originalRing[0][1]);
  assert.deepEqual(shore, originalRing.slice(0, -1));
  assert.deepEqual(jumps(shore), []);
});

test('unaffected rings and holes are retained and the atlas input is immutable', () => {
  const snapshot = JSON.stringify(countries);
  const { land, coast } = buildBasemapGeometry(countries);
  assert.equal(land.features.length, 177);
  assert.equal(coast.coordinates.length, countries.features.flatMap(rings).length);
  assert.deepEqual(land.features.flatMap(rings).flatMap(jumps), []);
  assert.deepEqual(coast.coordinates.flatMap(jumps), []);
  assert.equal(JSON.stringify(countries), snapshot);
  for (const [i, original] of countries.features.entries()) {
    const corrected = land.features[i];
    assert.equal(corrected.id, original.id);
    assert.deepEqual(corrected.properties, original.properties);
    assert.deepEqual(polygons(corrected).map(polygon => polygon.length), polygons(original).map(polygon => polygon.length));
    for (const [j, rawRing] of rings(original).entries()) {
      if (jumps(rawRing).length === 0) assert.equal(rings(corrected)[j], rawRing);
    }
  }
  const borders = mesh(atlas, atlas.objects.countries, (a, b) => a !== b);
  assert.deepEqual(borders.coordinates.flatMap(jumps), []);
});
