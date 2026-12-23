export type SurgeLevel = 'NORMAL' | 'MODERATE' | 'HIGH' | 'CRITICAL';

export interface SurgeCalculation {
  surgeMultiplier: number;
  surgeLevel: SurgeLevel;
  demandSupplyRatio: number;
  effectiveRadiusKm: number;
  batchingBoostActive: boolean;
}

/** Pure function mapping demand/supply ratio to surge multiplier and level. */
export function computeSurgeMetrics(
  demandReadyUnassigned: number,
  supplyFreeRiders: number,
  baseRadiusKm: number,
): SurgeCalculation {
  const ratio = demandReadyUnassigned / Math.max(1, supplyFreeRiders);
  let surgeMultiplier = 1.0;
  let surgeLevel: SurgeLevel = 'NORMAL';

  if (ratio > 3.5) {
    surgeMultiplier = 2.0;
    surgeLevel = 'CRITICAL';
  } else if (ratio > 2.0) {
    surgeMultiplier = 1.5;
    surgeLevel = 'HIGH';
  } else if (ratio > 1.0) {
    surgeMultiplier = 1.25;
    surgeLevel = 'MODERATE';
  }

  const effectiveRadiusKm = Math.min(50, Math.round(baseRadiusKm * surgeMultiplier * 100) / 100);
  const batchingBoostActive = surgeLevel === 'HIGH' || surgeLevel === 'CRITICAL';

  return {
    surgeMultiplier,
    surgeLevel,
    demandSupplyRatio: Math.round(ratio * 100) / 100,
    effectiveRadiusKm,
    batchingBoostActive,
  };
}
