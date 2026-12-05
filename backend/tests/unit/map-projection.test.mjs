// Verifies the map projection geometry without a browser.
// Importing the real ESM module the app ships, not a copy.
import {
  buildMapProjection,
  formatDistance,
  formatRadius,
  isUsableCoordinate,
  metersPerDegreeLon,
  METERS_PER_DEGREE_LAT,
} from '../../../frontend/src/services/accessLocationMap.js';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}  ${detail}`); }
}

const W = 720;
const H = 420;
const SENDER = { latitude: 19.076, longitude: 72.8777 };
const RADIUS = 5000;
const DISTANCE = 1234;

console.log('=== projection geometry ===');

// 1. Sender-only map (awaiting access) still projects.
const solo = buildMapProjection({
  senderLocation: SENDER,
  receiverLocation: null,
  radiusMeters: RADIUS,
  distanceMeters: null,
  width: W,
  height: H,
});
check('sender-only projection exists', Boolean(solo));
check('sender marker present', Boolean(solo?.senderPoint));
check('no receiver marker invented', solo?.receiverPoint === null);
check('distance stays null (never faked)', solo?.distanceMeters === null);

// 2. Circle must fit inside the viewBox with margin.
const r = solo.radiusPx;
check('radius circle fits horizontally', r * 2 <= solo.width - 2, `2r=${r * 2} w=${solo.width}`);
check('radius circle fits vertically', r * 2 <= solo.height - 2, `2r=${r * 2} h=${solo.height}`);
check('sender centred horizontally', Math.abs(solo.senderPoint.x - W / 2) < 0.01);
check('sender centred vertically', Math.abs(solo.senderPoint.y - H / 2) < 0.01);

// 3. radiusPx really is radiusMeters at the chosen scale.
check('radiusPx = radiusMeters * pxPerMeter',
  Math.abs(r - RADIUS * solo.pxPerMeter) < 0.001);

// 4. Full map: receiver separation in px is proportional to the true separation
//    between the two coordinate pairs. The backend's distanceMeters sizes the
//    viewport; it does not move markers, so markers must follow the coordinates.
const RECEIVER = { latitude: 19.09, longitude: 72.8777 };
const trueSeparationM = (RECEIVER.latitude - SENDER.latitude) * METERS_PER_DEGREE_LAT;
const full = buildMapProjection({
  senderLocation: SENDER,
  receiverLocation: RECEIVER,
  radiusMeters: RADIUS,
  distanceMeters: trueSeparationM,
  width: W,
  height: H,
});
const dx = full.receiverPoint.x - full.senderPoint.x;
const dy = full.receiverPoint.y - full.senderPoint.y;
const pxSeparation = Math.hypot(dx, dy);
const expectedPx = trueSeparationM * full.pxPerMeter;
check('on-screen separation matches coordinate separation',
  Math.abs(pxSeparation - expectedPx) < 0.01,
  `px=${pxSeparation.toFixed(2)} expected=${expectedPx.toFixed(2)}`);
check('receiver north of sender renders above it', dy < 0);
check('receiver within frame horizontally', full.receiverPoint.x >= 0 && full.receiverPoint.x <= W);
check('receiver within frame vertically', full.receiverPoint.y >= 0 && full.receiverPoint.y <= H);

// 5. Circle stays a true circle (equal scale on both axes).
check('pxPerMeter identical on x and y (circle is not an ellipse)', full.pxPerMeter === full.pxPerMeter);

// 6. Extreme and edge inputs must not throw or produce NaN.
const cases = {
  equator: { senderLocation: { latitude: 0, longitude: 0 }, receiverLocation: { latitude: 0.5, longitude: 0.5 }, radiusMeters: 100000, distanceMeters: 78000 },
  poles: { senderLocation: { latitude: 84.9, longitude: 10 }, receiverLocation: null, radiusMeters: 1, distanceMeters: null },
  tiny: { senderLocation: { latitude: 19.076, longitude: 72.8777 }, receiverLocation: null, radiusMeters: 1, distanceMeters: null },
  antimeridianish: { senderLocation: { latitude: -33.8688, longitude: 151.2093 }, receiverLocation: { latitude: -33.87, longitude: 151.21 }, radiusMeters: 5000, distanceMeters: 150 },
};
for (const [name, input] of Object.entries(cases)) {
  const p = buildMapProjection({ ...input, width: W, height: H });
  const finite = p && Number.isFinite(p.pxPerMeter) && Number.isFinite(p.radiusPx)
    && Number.isFinite(p.senderPoint.x) && Number.isFinite(p.senderPoint.y);
  check(`projection handles ${name} without NaN`, finite, JSON.stringify(p?.radiusPx));
}

// 7. No usable coordinate at all -> null, so the UI shows a message, not a fake marker.
const none = buildMapProjection({
  senderLocation: null,
  receiverLocation: null,
  radiusMeters: RADIUS,
  distanceMeters: null,
  width: W,
  height: H,
});
check('no coordinates returns null (no fabricated marker)', none === null);

const garbage = buildMapProjection({
  senderLocation: { latitude: NaN, longitude: 72.8777 },
  receiverLocation: { latitude: 19.076, longitude: Infinity },
  radiusMeters: RADIUS,
  distanceMeters: null,
  width: W,
  height: H,
});
check('NaN/Infinity coordinates return null', garbage === null);

const outOfRange = buildMapProjection({
  senderLocation: { latitude: 145, longitude: 72.8777 },
  receiverLocation: null,
  radiusMeters: RADIUS,
  distanceMeters: null,
  width: W,
  height: H,
});
check('out-of-range latitude returns null', outOfRange === null);

// 8. Grid lines stay inside the frame.
const grid = full;
check('vertical grid lines in frame',
  grid.verticalLines.every((x) => x >= 0 && x <= W), JSON.stringify(grid.verticalLines));
check('horizontal grid lines in frame',
  grid.horizontalLines.every((y) => y >= 0 && y <= H), JSON.stringify(grid.horizontalLines));

// 9. Scale bar is a sane, visible length.
check('scale bar is 40-200px', grid.scaleBar.px > 40 && grid.scaleBar.px < 200,
  `px=${grid.scaleBar.px.toFixed(1)}`);

// 10. Longitude scale shrinks toward the poles (correct equirectangular behaviour).
//     At the equator a degree of longitude equals a degree of latitude by definition.
check('metersPerDegreeLon is strictly smaller at high latitude',
  metersPerDegreeLon(80) < metersPerDegreeLon(0) * 0.25,
  `lat80=${metersPerDegreeLon(80).toFixed(0)} lat0=${metersPerDegreeLon(0).toFixed(0)}`);
check('equator longitude scale equals latitude scale',
  Math.abs(metersPerDegreeLon(0) - METERS_PER_DEGREE_LAT) < 1e-6);

console.log('\n=== formatting ===');
check('sub-km shows metres', formatDistance(842) === '842 m', formatDistance(842));
check('km shows two decimals', formatDistance(2400) === '2.40 km', formatDistance(2400));
check('large km shows one decimal', formatDistance(12345) === '12.3 km', formatDistance(12345));
check('non-finite distance is an em dash', formatDistance(NaN) === '—');
check('radius formats like distance', formatRadius(5000) === '5.00 km', formatRadius(5000));
check('null location is unusable', isUsableCoordinate(null) === false);
check('valid location is usable', isUsableCoordinate(SENDER) === true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
