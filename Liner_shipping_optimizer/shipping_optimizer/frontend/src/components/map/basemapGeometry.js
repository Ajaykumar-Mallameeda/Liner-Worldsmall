import { unwrapPath } from '../../services/seaRoutes.js';

/** Prepare World Atlas country rings for MapLibre's continuous, wrapped GeoJSON tile space. */
export function buildBasemapGeometry(countries) {
  const coastlines = [];
  const features = countries.features.map(feature => {
    const { geometry } = feature;
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    const renderedPolygons = polygons.map(polygon => polygon.map(ring => {
      const crossesDateline = ring.some(([lon], i) => i > 0 && Math.abs(lon - ring[i - 1][0]) > 180);
      if (!crossesDateline) {
        coastlines.push(ring);
        return ring;
      }

      // MapLibre clips and wraps the continuous ring when it builds tiles. A ±180 seam
      // vertex can occur twice at the same position after unwrapping.
      const continuous = unwrapPath(ring).filter(([lon, lat], i, points) =>
        i === 0 || lon !== points[i - 1][0] || lat !== points[i - 1][1]);
      coastlines.push(continuous);

      const first = continuous[0];
      const last = continuous.at(-1);
      if (feature.id === '010' && last[0] - first[0] === 360) {
        // Antarctica's mainland coast circles the pole. Close its fill along the
        // southern edge of the tile world and keep those fill edges out of the stroke.
        return [...continuous, [last[0], -90], [0, -90], [first[0], -90], first];
      }
      return continuous;
    }));
    const coordinates = geometry.type === 'Polygon' ? renderedPolygons[0] : renderedPolygons;
    return { ...feature, geometry: { ...geometry, coordinates } };
  });
  return {
    land: { ...countries, features },
    coast: { type: 'MultiLineString', coordinates: coastlines },
  };
}
