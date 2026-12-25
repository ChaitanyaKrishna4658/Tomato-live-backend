import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { locationStore } from "../locations/location.store.js";
import { round2 } from "../../lib/geo.js";

export interface SurgeSnapshot {
  multiplier: number;
  demand_supply_ratio: number;
  open_orders: number;
  available_riders: number;
  recommended_radius_km: number;
  tier: "NORMAL" | "MODERATE" | "HIGH" | "PEAK";
}

/**
 * Bonus: Surge-aware pricing & dispatch radius widening.
 * Computes live demand/supply ratio from active orders vs available online riders.
 */
export async function computeSurgeSnapshot(): Promise<SurgeSnapshot> {
  const [openOrders, onlineRidersWithCapacity] = await Promise.all([
    prisma.order.count({
      where: {
        status: { in: ["ACCEPTED", "READY"] },
        riderId: null,
      },
    }),
    prisma.rider.findMany({
      where: {
        id: { in: locationStore.getOnlineRiderIds() },
      },
      select: { capacity: true, activeOrderCount: true },
    }),
  ]);

  const availableRiders = onlineRidersWithCapacity.filter(
    (r) => r.activeOrderCount < r.capacity
  ).length;

  const ratio = availableRiders > 0 ? openOrders / availableRiders : openOrders > 0 ? openOrders + 1 : 0;

  let multiplier = 1.0;
  let tier: SurgeSnapshot["tier"] = "NORMAL";
  let recommendedRadiusKm = env.DISPATCH_BASE_RADIUS_KM;

  if (ratio >= 3.0) {
    multiplier = 1.75;
    tier = "PEAK";
    recommendedRadiusKm = env.DISPATCH_MAX_RADIUS_KM;
  } else if (ratio >= 2.0) {
    multiplier = 1.5;
    tier = "HIGH";
    recommendedRadiusKm = Math.min(env.DISPATCH_MAX_RADIUS_KM, env.DISPATCH_BASE_RADIUS_KM * 2);
  } else if (ratio >= 1.2) {
    multiplier = 1.25;
    tier = "MODERATE";
    recommendedRadiusKm = Math.min(env.DISPATCH_MAX_RADIUS_KM, env.DISPATCH_BASE_RADIUS_KM * 1.5);
  }

  return {
    multiplier: round2(multiplier),
    demand_supply_ratio: round2(ratio),
    open_orders: openOrders,
    available_riders: availableRiders,
    recommended_radius_km: round2(recommendedRadiusKm),
    tier,
  };
}
