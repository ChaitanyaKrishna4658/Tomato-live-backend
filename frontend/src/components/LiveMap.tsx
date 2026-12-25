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
  const tileRef = useRef<L.TileLayer | null>(null);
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

    tileRef.current = L.tileLayer(
      isDark
        ? "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
        : "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png",
      {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap &copy; CARTO",
      }
    ).addTo(map);

    return () => {
      map.remove();
      mapRef.current = null;
      tileRef.current = null;
      restMarkerRef.current = null;
      dropMarkerRef.current = null;
      routeLineRef.current = null;
      trailLineRef.current = null;
      riderMarkersRef.current.clear();
    };
  }, [center.lat, center.lng]);

  // Swap tile theme dynamically
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (tileRef.current) {
      map.removeLayer(tileRef.current);
    }
    tileRef.current = L.tileLayer(
      isDark
        ? "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
        : "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png",
      {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap &copy; CARTO",
      }
    ).addTo(map);
  }, [isDark]);

  // Sync markers and trails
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
          weight: 2,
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
            weight: 2,
            opacity: 0.7,
            dashArray: "6 8",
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
          weight: 3.5,
          opacity: 0.9,
        }).addTo(map);
      } else {
        trailLineRef.current.setLatLngs(trail);
      }
    } else if (trailLineRef.current) {
      map.removeLayer(trailLineRef.current);
      trailLineRef.current = null;
    }

    // Cleanup old rider markers when fleet resets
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
      const size = isAssigned ? 18 : 12;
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
    <div className="mission-card p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Radio className="w-4 h-4 text-red-500" aria-hidden="true" />
          <h2 className="text-sm font-bold tracking-tight">Live Radar Map &amp; GPS Trail</h2>
        </div>
        <button
          type="button"
          disabled={!canSimulate}
          onClick={onToggleSimulate}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
            simulating
              ? "bg-red-600 text-white hover:bg-red-500"
              : "bg-emerald-600 text-white hover:bg-emerald-500"
          }`}
        >
          <Navigation className="w-3.5 h-3.5" aria-hidden="true" />
          {simulating ? "Stop Rider Ride" : "Simulate Live Ride"}
        </button>
      </div>

      <div
        ref={containerRef}
        className="w-full h-[380px] rounded-xl overflow-hidden border border-[var(--border-subtle)]"
        aria-label="Live delivery radar map"
      />

      <div className="flex flex-wrap items-center gap-4 text-xs text-muted">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-red-500" aria-hidden="true" />
          Restaurant Radar
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-blue-500" aria-hidden="true" />
          Dropoff Beacon
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" aria-hidden="true" />
          Assigned Rider + Trail
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-slate-500" aria-hidden="true" />
          Idle Online Riders
        </span>
      </div>
    </div>
  );
}
