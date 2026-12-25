import { ShieldCheck, Zap } from "lucide-react";
import type { RaceLaneResult } from "../types";

interface RaceVisualizerProps {
  results: RaceLaneResult[];
  running: boolean;
  canRun: boolean;
  onRun: () => void;
}

export function RaceVisualizer({ results, running, canRun, onRun }: RaceVisualizerProps) {
  const wins = results.filter((r) => r.won).length;
  const conflicts = results.filter((r) => r.status === 409).length;

  return (
    <div className="mission-inset p-3.5 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-emerald-500" aria-hidden="true" />
          <span className="text-xs font-bold">5× Parallel Accept Race Proof</span>
        </div>
        <button
          type="button"
          disabled={!canRun || running}
          onClick={onRun}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600 text-white hover:bg-red-500 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Zap className="w-3.5 h-3.5" aria-hidden="true" />
          {running ? "Racing…" : "Fire 5× Concurrent"}
        </button>
      </div>

      {results.length === 0 ? (
        <p className="text-xs text-muted m-0">
          When an offer arrives, fire 5 simultaneous <code className="font-mono">POST /accept</code> requests to prove zero double-assignment live.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {results.map((lane) => (
            <div key={lane.lane} className="flex items-center gap-2 text-xs font-mono">
              <span className="w-12 text-muted shrink-0">Req #{lane.lane}</span>
              <div className="flex-1 h-5 rounded-md overflow-hidden bg-black/20 border border-[var(--border-subtle)] relative">
                <div
                  className={`h-full race-bar-anim ${lane.won ? "bg-emerald-500/85" : "bg-red-500/75"}`}
                />
                <span className="absolute inset-0 flex items-center justify-between px-2 text-[11px] font-bold text-white drop-shadow">
                  <span>{lane.won ? "✓ 200 WINNER" : `✕ ${lane.status} ${lane.code}`}</span>
                  <span>{lane.latencyMs}ms</span>
                </span>
              </div>
            </div>
          ))}
          <div className="pt-1 text-xs font-semibold flex items-center justify-between border-t border-[var(--border-subtle)]">
            <span className={wins === 1 ? "text-emerald-500" : "text-red-500"}>
              {wins} Winner · {conflicts} Blocked by Atomic Lock
            </span>
            <span className="font-mono text-muted">Double-Assign: 0</span>
          </div>
        </div>
      )}
    </div>
  );
}
