import test from "node:test";
import assert from "node:assert/strict";
import {
  angleDiffDegrees,
  bearingDegrees,
  computeOrderEtaSeconds,
  getNearbyGridCells,
  haversineKm,
  toGridCell,
} from "../../src/lib/geo.js";

test("haversineKm computes realistic city distances", () => {
  const mgRoad = { lat: 12.9756, lng: 77.6066 };
  const indiranagar = { lat: 12.9784, lng: 77.6408 };
  const km = haversineKm(mgRoad, indiranagar);
  assert.ok(km > 3.5 && km < 4.0, `Expected ~3.7km, got ${km}`);
});

test("spatial grid cells cover nearby coordinates", () => {
  const restaurant = { lat: 12.9716, lng: 77.5946 };
  const nearbyRider = { lat: 12.9801, lng: 77.6022 };
  const cells = new Set(getNearbyGridCells(restaurant.lat, restaurant.lng, 2));
  const riderCell = toGridCell(nearbyRider.lat, nearbyRider.lng).key;
  assert.ok(cells.has(riderCell), "Nearby rider cell should be covered by radius query");
});

test("ETA decreases as rider approaches dropoff", () => {
  const restaurant = { lat: 12.9716, lng: 77.5946 };
  const dropoff = { lat: 12.9916, lng: 77.6146 };
  const farEta = computeOrderEtaSeconds({
    status: "PICKED_UP",
    restaurant,
    dropoff,
    riderLocation: restaurant,
    riderSpeedMps: 6,
  });
  const nearEta = computeOrderEtaSeconds({
    status: "PICKED_UP",
    restaurant,
    dropoff,
    riderLocation: { lat: 12.9896, lng: 77.6126 },
    riderSpeedMps: 6,
  });
  assert.ok(farEta !== null && nearEta !== null && nearEta < farEta);
});

test("bearing and angleDiff detect same-route orders for batching", () => {
  const origin = { lat: 12.9716, lng: 77.5946 };
  const b1 = bearingDegrees(origin, { lat: 12.99, lng: 77.61 });
  const b2 = bearingDegrees(origin, { lat: 12.995, lng: 77.608 });
  const opposite = bearingDegrees(origin, { lat: 12.95, lng: 77.57 });
  assert.ok(angleDiffDegrees(b1, b2) < 30);
  assert.ok(angleDiffDegrees(b1, opposite) > 140);
});
