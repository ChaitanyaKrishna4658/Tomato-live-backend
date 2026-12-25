import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { getNearbyGridCells, haversineKm, toGridCell, type GeoPoint } from "../../lib/geo.js";
import { logger } from "../../lib/logger.js";

export interface RiderLocationEntry {
  riderId: string;
  lat: number;
  lng: number;
  heading: number | null;
  speedMps: number | null;
  lastPingMs: number;
  cellKey: string;
  isOnline: boolean;
  dirty: boolean; // Pending async flush to PostgreSQL
}

export interface NearbyRiderResult {
  riderId: string;
  lat: number;
  lng: number;
  heading: number | null;
  speedMps: number | null;
  distanceKm: number;
  lastPingAt: Date;
}

/**
 * High-frequency rider location store backed by an O(1) in-memory spatial grid index
 * with batched write-behind persistence to PostgreSQL.
 *
 * Why this design scales:
 * - GPS pings every 5s hit RAM in O(1) (<0.05ms), avoiding 10,000+ DB row writes/sec.
 * - Nearest-rider radius queries scan only nearby ~1.1km grid buckets instead of full table scans.
 * - Riders silent > RIDER_OFFLINE_AFTER_SECONDS (60s) are evicted lazily on read AND by a 5s reaper.
 * - Dirty locations flush to Postgres in batched updates so restarts hydrate cleanly.
 */
class LocationStore {
  private readonly riders = new Map<string, RiderLocationEntry>();
  private readonly grid = new Map<string, Set<string>>();
  private reaperTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private totalPingsProcessed = 0;
  private flushing = false;

  get offlineThresholdMs(): number {
    return env.RIDER_OFFLINE_AFTER_SECONDS * 1000;
  }

  /**
   * Hydrate recently-active riders from PostgreSQL on startup.
   */
  async hydrateFromDb(): Promise<number> {
    const cutoff = new Date(Date.now() - this.offlineThresholdMs);
    const activeRiders = await prisma.rider.findMany({
      where: {
        isOnline: true,
        lastLat: { not: null },
        lastLng: { not: null },
        lastPingAt: { gte: cutoff },
      },
      select: {
        id: true,
        lastLat: true,
        lastLng: true,
        heading: true,
        speedMps: true,
        lastPingAt: true,
      },
    });

    for (const r of activeRiders) {
      if (r.lastLat === null || r.lastLng === null || !r.lastPingAt) continue;
      this.setEntry(r.id, r.lastLat, r.lastLng, r.heading, r.speedMps, r.lastPingAt.getTime(), false);
    }

    logger.info("Location store hydrated from PostgreSQL", { count: activeRiders.length });
    return activeRiders.length;
  }

  startBackgroundJobs(): void {
    if (!this.reaperTimer) {
      this.reaperTimer = setInterval(() => {
        void this.reapOfflineRiders();
      }, 5000);
      this.reaperTimer.unref();
    }

    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => {
        void this.flushDirtyLocations();
      }, env.LOCATION_FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  stopBackgroundJobs(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  /**
   * Record a rider GPS ping in O(1).
   */
  updateLocation(params: {
    riderId: string;
    lat: number;
    lng: number;
    heading?: number | null;
    speedMps?: number | null;
    timestampMs?: number;
    markDirty?: boolean;
  }): RiderLocationEntry {
    const {
      riderId,
      lat,
      lng,
      heading = null,
      speedMps = null,
      timestampMs = Date.now(),
      markDirty = true,
    } = params;
    this.totalPingsProcessed += 1;
    return this.setEntry(riderId, lat, lng, heading, speedMps, timestampMs, markDirty);
  }

  private setEntry(
    riderId: string,
    lat: number,
    lng: number,
    heading: number | null,
    speedMps: number | null,
    lastPingMs: number,
    dirty: boolean
  ): RiderLocationEntry {
    const { key: newCell } = toGridCell(lat, lng);
    const existing = this.riders.get(riderId);

    if (existing && existing.cellKey !== newCell) {
      const oldBucket = this.grid.get(existing.cellKey);
      if (oldBucket) {
        oldBucket.delete(riderId);
        if (oldBucket.size === 0) this.grid.delete(existing.cellKey);
      }
    }

    let bucket = this.grid.get(newCell);
    if (!bucket) {
      bucket = new Set<string>();
      this.grid.set(newCell, bucket);
    }
    bucket.add(riderId);

    const entry: RiderLocationEntry = {
      riderId,
      lat,
      lng,
      heading: heading ?? existing?.heading ?? null,
      speedMps: speedMps ?? existing?.speedMps ?? null,
      lastPingMs,
      cellKey: newCell,
      isOnline: true,
      dirty: dirty || (existing?.dirty ?? false),
    };
    this.riders.set(riderId, entry);
    return entry;
  }

  /**
   * Read rider location if fresh (returns null if silent > offlineThresholdMs).
   */
  getRiderLocation(riderId: string, nowMs = Date.now()): RiderLocationEntry | null {
    const entry = this.riders.get(riderId);
    if (!entry) return null;
    if (!entry.isOnline || nowMs - entry.lastPingMs > this.offlineThresholdMs) {
      return null;
    }
    return entry;
  }

  /**
   * Return the latest known location even if offline (useful for displaying last seen on tracking).
   */
  getLastKnownLocation(riderId: string): RiderLocationEntry | null {
    return this.riders.get(riderId) ?? null;
  }

  /**
   * Query online riders within radiusKm sorted nearest-first.
   */
  findNearbyRiders(center: GeoPoint, radiusKm: number, limit = 50, excludeIds?: Set<string>): NearbyRiderResult[] {
    const nowMs = Date.now();
    const cells = getNearbyGridCells(center.lat, center.lng, radiusKm);
    const results: NearbyRiderResult[] = [];

    for (const cellKey of cells) {
      const bucket = this.grid.get(cellKey);
      if (!bucket) continue;

      for (const riderId of bucket) {
        if (excludeIds?.has(riderId)) continue;
        const entry = this.riders.get(riderId);
        if (!entry || !entry.isOnline) continue;
        if (nowMs - entry.lastPingMs > this.offlineThresholdMs) continue;

        const distanceKm = haversineKm(center, { lat: entry.lat, lng: entry.lng });
        if (distanceKm <= radiusKm) {
          results.push({
            riderId: entry.riderId,
            lat: entry.lat,
            lng: entry.lng,
            heading: entry.heading,
            speedMps: entry.speedMps,
            distanceKm,
            lastPingAt: new Date(entry.lastPingMs),
          });
        }
      }
    }

    results.sort((a, b) => a.distanceKm - b.distanceKm);
    return results.slice(0, limit);
  }

  /**
   * Mark riders silent > 60s as offline in both spatial grid and PostgreSQL.
   */
  async reapOfflineRiders(nowMs = Date.now()): Promise<string[]> {
    const expiredIds: string[] = [];

    for (const [riderId, entry] of this.riders.entries()) {
      if (entry.isOnline && nowMs - entry.lastPingMs > this.offlineThresholdMs) {
        entry.isOnline = false;
        const bucket = this.grid.get(entry.cellKey);
        if (bucket) {
          bucket.delete(riderId);
          if (bucket.size === 0) this.grid.delete(entry.cellKey);
        }
        expiredIds.push(riderId);
      }
    }

    if (expiredIds.length > 0) {
      try {
        await prisma.rider.updateMany({
          where: { id: { in: expiredIds } },
          data: { isOnline: false },
        });
        logger.info("Marked silent riders offline", { count: expiredIds.length });
      } catch (err) {
        logger.error("Failed to mark silent riders offline in DB", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Also sweep DB in case another instance/restart left stale online rows
    try {
      const cutoff = new Date(nowMs - this.offlineThresholdMs);
      await prisma.rider.updateMany({
        where: {
          isOnline: true,
          lastPingAt: { lt: cutoff },
        },
        data: { isOnline: false },
      });
    } catch {
      // Non-fatal background sweep
    }

    return expiredIds;
  }

  /**
   * Flush dirty location updates in batched SQL VALUES updates to PostgreSQL.
   */
  async flushDirtyLocations(): Promise<number> {
    if (this.flushing) return 0;
    const dirtyEntries: RiderLocationEntry[] = [];
    for (const entry of this.riders.values()) {
      if (entry.dirty) {
        dirtyEntries.push({ ...entry });
        entry.dirty = false;
      }
    }
    if (dirtyEntries.length === 0) return 0;

    this.flushing = true;
    try {
      // Process in chunks of 100 to keep parameter count bounded
      const chunkSize = 100;
      for (let i = 0; i < dirtyEntries.length; i += chunkSize) {
        const chunk = dirtyEntries.slice(i, i + chunkSize);
        await prisma.$transaction(
          chunk.map((e) =>
            prisma.rider.updateMany({
              where: { id: e.riderId },
              data: {
                lastLat: e.lat,
                lastLng: e.lng,
                heading: e.heading,
                speedMps: e.speedMps,
                lastPingAt: new Date(e.lastPingMs),
                isOnline: e.isOnline,
              },
            })
          )
        );
      }
      return dirtyEntries.length;
    } catch (err) {
      // Re-mark entries dirty so next tick retries
      for (const e of dirtyEntries) {
        const live = this.riders.get(e.riderId);
        if (live && live.lastPingMs === e.lastPingMs) {
          live.dirty = true;
        }
      }
      logger.error("Failed to flush dirty rider locations", {
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    } finally {
      this.flushing = false;
    }
  }

  getOnlineRiderCount(nowMs = Date.now()): number {
    let count = 0;
    for (const entry of this.riders.values()) {
      if (entry.isOnline && nowMs - entry.lastPingMs <= this.offlineThresholdMs) {
        count += 1;
      }
    }
    return count;
  }

  getOnlineRiderIds(nowMs = Date.now()): string[] {
    const ids: string[] = [];
    for (const entry of this.riders.values()) {
      if (entry.isOnline && nowMs - entry.lastPingMs <= this.offlineThresholdMs) {
        ids.push(entry.riderId);
      }
    }
    return ids;
  }

  getStats() {
    return {
      tracked_riders: this.riders.size,
      online_riders: this.getOnlineRiderCount(),
      active_grid_cells: this.grid.size,
      total_pings_processed: this.totalPingsProcessed,
    };
  }

  removeRider(riderId: string): void {
    const entry = this.riders.get(riderId);
    if (!entry) return;
    const bucket = this.grid.get(entry.cellKey);
    if (bucket) {
      bucket.delete(riderId);
      if (bucket.size === 0) this.grid.delete(entry.cellKey);
    }
    this.riders.delete(riderId);
  }
}

export const locationStore = new LocationStore();
