import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeEta, evaluateRouteBatch, haversineKm, isValidCoordinates } from '../../src/lib/geo';
import { computeSurgeMetrics } from '../../src/lib/surge';
import { riderLocation, supportAsk } from '../../src/validators/schemas';

describe('geo utilities', () => {
  it('validates geographical coordinates strictly', () => {
    assert.equal(isValidCoordinates({ lat: 29.95, lng: 76.82 }), true);
    assert.equal(isValidCoordinates({ lat: 90, lng: -180 }), true);
    assert.equal(isValidCoordinates({ lat: 91, lng: 0 }), false);
    assert.equal(isValidCoordinates({ lat: 0, lng: 181 }), false);
    assert.equal(isValidCoordinates({ lat: Number.NaN, lng: 76.82 }), false);
  });

  it('computes accurate Haversine distances', () => {
    const a = { lat: 28.6139, lng: 77.2090 }; // New Delhi
    const b = { lat: 28.4595, lng: 77.0266 }; // Gurugram
    const d = haversineKm(a, b);
    assert.ok(d > 23 && d < 26, `expected ~24.8km, got ${d}`);
    assert.equal(haversineKm(a, a), 0);
  });

  it('computes honest ETAs without fabricating missing rider data', () => {
    const rest = { lat: 29.95, lng: 76.82 };
    const dest = { lat: 29.97, lng: 76.84 };
    const rider = { lat: 29.94, lng: 76.81 };
    const now = 1_800_000_000_000;

    const placed = computeEta({ status: 'PLACED', restaurantLocation: rest, deliveryLocation: dest, riderLocation: null, riderAssigned: false, nowMs: now });
    assert.equal(placed.basis, 'awaiting_payment');
    assert.equal(placed.etaSeconds, null);

    const readyUnassigned = computeEta({ status: 'READY', restaurantLocation: rest, deliveryLocation: dest, riderLocation: null, riderAssigned: false, nowMs: now });
    assert.equal(readyUnassigned.basis, 'awaiting_rider');
    assert.equal(readyUnassigned.estimatedArrivalAt, null);
    assert.ok(readyUnassigned.distanceKm !== null && readyUnassigned.distanceKm > 0);

    const pickedNoLoc = computeEta({ status: 'PICKED_UP', restaurantLocation: rest, deliveryLocation: dest, riderLocation: null, riderAssigned: true, nowMs: now });
    assert.equal(pickedNoLoc.basis, 'rider_location_unavailable');
    assert.equal(pickedNoLoc.etaSeconds, null);

    const pickedLive = computeEta({ status: 'PICKED_UP', restaurantLocation: rest, deliveryLocation: dest, riderLocation: rider, riderAssigned: true, speedKmh: 25, nowMs: now });
    assert.equal(pickedLive.basis, 'rider_to_delivery');
    assert.ok(pickedLive.etaMinutes !== null && pickedLive.etaMinutes >= 1);
    assert.ok(pickedLive.estimatedArrivalAt !== null);

    const delivered = computeEta({ status: 'DELIVERED', restaurantLocation: rest, deliveryLocation: dest, riderLocation: rider, riderAssigned: true, nowMs: now });
    assert.equal(delivered.basis, 'terminal');
    assert.equal(delivered.etaSeconds, null);
  });

  it('validates riderLocation and supportAsk payloads', () => {
    assert.ok(riderLocation.safeParse({ lat: 29.95, lng: 76.82 }).success);
    assert.ok(riderLocation.safeParse({ lat: 29.95, lng: 76.82, isAvailable: false }).success);
    assert.ok(!riderLocation.safeParse({ lat: 95, lng: 76.82 }).success);
    assert.ok(!riderLocation.safeParse({ lat: 29.95, lng: -200 }).success);
    assert.ok(supportAsk.safeParse({ orderId: '00000000-0000-4000-8000-000000000000', question: 'Where is my order?' }).success);
    assert.ok(supportAsk.safeParse({ question: 'Why is my order late?' }).success);
    assert.ok(!supportAsk.safeParse({ question: '' }).success);
  });

  it('matches same-route orders for batching and rejects opposite directions', () => {
    const restA = { lat: 29.950, lng: 76.820 };
    const dropA = { lat: 29.970, lng: 76.840 };
    const restSameCorridor = { lat: 29.952, lng: 76.822 };
    const dropSameCorridor = { lat: 29.972, lng: 76.841 };
    const dropOpposite = { lat: 29.910, lng: 76.780 };
    const restFar = { lat: 30.050, lng: 76.950 };

    const good = evaluateRouteBatch(restA, dropA, restSameCorridor, dropSameCorridor);
    assert.equal(good.matched, true);
    assert.ok(good.headingCosine > 0.9);
    assert.ok(good.scoreBonusKm > 0);

    const opposite = evaluateRouteBatch(restA, dropA, restSameCorridor, dropOpposite);
    assert.equal(opposite.matched, false);
    assert.equal(opposite.scoreBonusKm, 0);

    const farPickup = evaluateRouteBatch(restA, dropA, restFar, dropSameCorridor);
    assert.equal(farPickup.matched, false);
  });

  it('computes surge multipliers and dynamic radii across demand/supply ratios', () => {
    const normal = computeSurgeMetrics(5, 10, 15);
    assert.equal(normal.surgeLevel, 'NORMAL');
    assert.equal(normal.surgeMultiplier, 1.0);
    assert.equal(normal.effectiveRadiusKm, 15);
    assert.equal(normal.batchingBoostActive, false);

    const moderate = computeSurgeMetrics(15, 10, 15);
    assert.equal(moderate.surgeLevel, 'MODERATE');
    assert.equal(moderate.surgeMultiplier, 1.25);

    const high = computeSurgeMetrics(25, 10, 15);
    assert.equal(high.surgeLevel, 'HIGH');
    assert.equal(high.surgeMultiplier, 1.5);
    assert.equal(high.batchingBoostActive, true);

    const critical = computeSurgeMetrics(40, 10, 15);
    assert.equal(critical.surgeLevel, 'CRITICAL');
    assert.equal(critical.surgeMultiplier, 2.0);
    assert.equal(critical.effectiveRadiusKm, 30);
    assert.equal(critical.batchingBoostActive, true);
  });
});
