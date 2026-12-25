import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Activity, Clock } from "lucide-react";
import type { EtaPoint, PingLatencyPoint } from "../types";

interface TelemetryChartsProps {
  etaHistory: EtaPoint[];
  pingLatencies: PingLatencyPoint[];
}

export function TelemetryCharts({ etaHistory, pingLatencies }: TelemetryChartsProps) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      <div className="mission-card p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-red-500" aria-hidden="true" />
            <h2 className="text-sm font-bold tracking-tight">Live ETA Countdown (s)</h2>
          </div>
          <span className="text-xs font-mono text-muted">
            {etaHistory.length > 0 ? `${etaHistory[etaHistory.length - 1].etaSeconds}s` : "waiting"}
          </span>
        </div>
        <div className="h-[170px] w-full">
          {etaHistory.length === 0 ? (
            <div className="h-full mission-inset flex items-center justify-center text-xs text-muted">
              Place an order &amp; stream pings to chart live ETA decay
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={etaHistory}>
                <defs>
                  <linearGradient id="etaGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#ef4444" stopOpacity={0.4} />
                    <stop offset="95%" stopColor="#ef4444" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.18)" />
                <XAxis dataKey="time" tick={{ fontSize: 10, fill: "#94a3b8" }} />
                <YAxis tick={{ fontSize: 10, fill: "#94a3b8" }} width={40} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#11151d",
                    border: "1px solid #232a3a",
                    borderRadius: "8px",
                    fontSize: "12px",
                    color: "#f1f5f9",
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="etaSeconds"
                  stroke="#ef4444"
                  strokeWidth={2}
                  fill="url(#etaGrad)"
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>

      <div className="mission-card p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-emerald-500" aria-hidden="true" />
            <h2 className="text-sm font-bold tracking-tight">GPS Ping Write Latency (ms)</h2>
          </div>
          <span className="text-xs font-mono text-muted">
            {pingLatencies.length > 0 ? `${pingLatencies[pingLatencies.length - 1].ms}ms` : "waiting"}
          </span>
        </div>
        <div className="h-[170px] w-full">
          {pingLatencies.length === 0 ? (
            <div className="h-full mission-inset flex items-center justify-center text-xs text-muted">
              Start rider movement to observe live ping round-trip latency
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={pingLatencies}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.18)" />
                <XAxis dataKey="tick" tick={{ fontSize: 10, fill: "#94a3b8" }} />
                <YAxis tick={{ fontSize: 10, fill: "#94a3b8" }} width={40} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#11151d",
                    border: "1px solid #232a3a",
                    borderRadius: "8px",
                    fontSize: "12px",
                    color: "#f1f5f9",
                  }}
                />
                <Bar dataKey="ms" fill="#10b981" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>
    </div>
  );
}
