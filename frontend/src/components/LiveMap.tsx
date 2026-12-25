import { useEffect, useRef } from "react";
import L from "leaflet";
import { Navigation, Radio } from "lucide-react";
import type { OrderData, RestaurantActor, RiderActor } from "../types";

interface LiveMapProps {
  center: { lat: number; lng: number };
  restaurants: RestaurantActor[];
  riders: RiderActor[];
  order: OrderData | null;
  trail: Array<[number, number]>;
  isDark: boolean;
  simulating: boolean;
  canSimulate: boolean;
  onToggleSimulate: () => void;
}

// Free, zero-API-key Esri basemap tiles (no referrer blocking on deployed apps)
const DARK_BASE =
  "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}";
const DARK_LABELS =
  "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}";
const LIGHT_BASE =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}";

export function LiveMap({
  center,
  restaurants,
  riders,
  order,
  trail,
  isDark,
  simulating,
  canSimulate,
  onToggleSimulate,
}: LiveMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileGroupRef = useRef<L.LayerGroup | null>(null);
  const restMarkerRef = useRef<L.Marker | null>(null);
  const dropMarkerRef = useRef<L.CircleMarker | null>(null);
  const routeLineRef = useRef<L.Polyline | null>(null);
  const trailLineRef = useRef<L.Polyline | null>(null);
  const riderMarkersRef = useRef<Map<string, L.Marker>>(new Map());

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, { zoomControl: true }).setView(
      [center.lat, center.lng],
      14
    );
    mapRef.current = map;
    tileGroupRef.current = L.layerGroup().addTo(map);

    const raf = requestAnimationFrame(() => map.invalidateSize());
    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(containerRef.current);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      tileGroupRef.current = null;
      restMarkerRef.current = null;
      dropMarkerRef.current = null;
      routeLineRef.current = null;
      trailLineRef.current = null;
      riderMarkersRef.current.clear();
    };
  }, [center.lat, center.lng]);

  // Load native Esri dark or light tiles dynamically
  useEffect(() => {
    const group = tileGroupRef.current;
    if (!group) return;
    group.clearLayers();

    if (isDark) {
      L.tileLayer(DARK_BASE, {
        maxZoom: 16,
        attribution: "Tiles &copy; Esri",
      }).addTo(group);
      L.tileLayer(DARK_LABELS, {
        maxZoom: 16,
        opacity: 0.9,
      }).addTo(group);
    } else {
      L.tileLayer(LIGHT_BASE, {
        maxZoom: 19,
        attribution: "Tiles &copy; Esri",
      }).addTo(group);
    }
  }, [isDark]);

  // Sync markers, route polyline, and live GPS breadcrumb trail
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const rest = restaurants[0];
    if (rest) {
      const icon = L.divIcon({
        className: "",
        html: `<div class="radar-pin"><div class="radar-pin-ring"></div><div class="radar-pin-core"></div></div>`,
        iconSize: [18, 18],
        iconAnchor: [9, 9],
      });
      if (!restMarkerRef.current) {
        restMarkerRef.current = L.marker([rest.lat, rest.lng], { icon })
          .bindTooltip(rest.name, { direction: "top" })
          .addTo(map);
      } else {
        restMarkerRef.current.setLatLng([rest.lat, rest.lng]);
      }
    }

    if (order) {
      const dropPos: [number, number] = [order.delivery_lat, order.delivery_lng];
      if (!dropMarkerRef.current) {
        dropMarkerRef.current = L.circleMarker(dropPos, {
          radius: 9,
          color: "#ffffff",
          weight: 2.5,
          fillColor: "#3b82f6",
          fillOpacity: 1,
        })
          .bindTooltip("Customer Dropoff", { direction: "top" })
          .addTo(map);
      } else {
        dropMarkerRef.current.setLatLng(dropPos);
      }

      if (rest) {
        const line: [number, number][] = [
          [rest.lat, rest.lng],
          dropPos,
        ];
        if (!routeLineRef.current) {
          routeLineRef.current = L.polyline(line, {
            color: "#ef4444",
            weight: 2.5,
            opacity: 0.85,
            dashArray: "7 8",
          }).addTo(map);
        } else {
          routeLineRef.current.setLatLngs(line);
        }
      }
    } else {
      if (dropMarkerRef.current) {
        map.removeLayer(dropMarkerRef.current);
        dropMarkerRef.current = null;
      }
      if (routeLineRef.current) {
        map.removeLayer(routeLineRef.current);
        routeLineRef.current = null;
      }
    }

    // Rider GPS breadcrumb trail
    if (trail.length > 1) {
      if (!trailLineRef.current) {
        trailLineRef.current = L.polyline(trail, {
          color: "#10b981",
          weight: 4,
          opacity: 0.95,
        }).addTo(map);
      } else {
        trailLineRef.current.setLatLngs(trail);
      }
    } else if (trailLineRef.current) {
      map.removeLayer(trailLineRef.current);
      trailLineRef.current = null;
    }

    // Remove stale rider markers
    const activeIds = new Set(riders.map((r) => r.id));
    for (const [id, m] of riderMarkersRef.current.entries()) {
      if (!activeIds.has(id)) {
        map.removeLayer(m);
        riderMarkersRef.current.delete(id);
      }
    }

    for (const rider of riders) {
      const isAssigned = order?.rider_id === rider.id;
      const bg = isAssigned ? "#10b981" : "#64748b";
      const size = isAssigned ? 18 : 13;
      const icon = L.divIcon({
        className: "",
        html: `<div class="rider-dot-marker" style="width:${size}px;height:${size}px;background:${bg};"></div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });

      const existing = riderMarkersRef.current.get(rider.id);
      if (!existing) {
        const marker = L.marker([rider.lat, rider.lng], { icon })
          .bindTooltip(`${rider.shortId}${isAssigned ? " (ASSIGNED)" : ""}`, { direction: "top" })
          .addTo(map);
        riderMarkersRef.current.set(rider.id, marker);
      } else {
        existing.setLatLng([rider.lat, rider.lng]);
        existing.setIcon(icon);
      }
    }
  }, [restaurants, riders, order, trail]);

  return (
    <div className="mission-card p-3.5 flex flex-col gap-2.5 h-full">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Radio className="w-4 h-4 text-red-500 animate-pulse" aria-hidden="true" />
          <h2 className="text-sm font-bold tracking-tight">Live City Radar</h2>
          <span className="text-[11px] font-mono text-muted">Bengaluru · 12.9716, 77.5946</span>
        </div>
        <button
          type="button"
          disabled={!canSimulate}
          onClick={onToggleSimulate}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
            simulating
              ? "bg-red-600 text-white hover:bg-red-500 shadow-md shadow-red-600/25"
              : "bg-emerald-600 text-white hover:bg-emerald-500 shadow-md shadow-emerald-600/25"
          }`}
        >
          <Navigation className="w-3.5 h-3.5" aria-hidden="true" />
          {simulating ? "Stop Live Ride" : "Simulate Live Ride"}
        </button>
      </div>

      <div
        ref={containerRef}
        className={`w-full h-[460px] rounded-xl overflow-hidden border border-[var(--border-subtle)] ${
          isDark ? "map-dark" : ""
        }`}
        aria-label="Live delivery radar map"
      />

      <div className="flex flex-wrap items-center justify-between gap-3 text-[11px] text-muted px-0.5">
        <div className="flex flex-wrap items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-red-500 shadow-sm shadow-red-500/60" aria-hidden="true" />
            Restaurant Radar
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-blue-500" aria-hidden="true" />
            Customer Dropoff
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" aria-hidden="true" />
            Assigned Rider &amp; Trail
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-slate-500" aria-hidden="true" />
            Idle Fleet
          </span>
        </div>
        <span className="font-mono text-[10px]">
          {trail.length > 0 ? `${trail.length} GPS pts` : "Esri Basemap · Keyless"}
        </span>
      </div>
    </div>
  );
}
