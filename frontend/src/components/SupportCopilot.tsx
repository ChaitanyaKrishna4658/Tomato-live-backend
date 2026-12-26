import { useState, type FormEvent } from "react";
import { Bot, Send, Wrench } from "lucide-react";
import type { SupportMessage } from "../types";

interface SupportCopilotProps {
  messages: SupportMessage[];
  disabled: boolean;
  loading: boolean;
  latestDelayCategory: string;
  isDelayed: boolean;
  onAsk: (question: string) => void;
}

const PRESETS = [
  "Where is my order?",
  "Why is it late?",
  "What is the ETA?",
  "Who is my rider?",
  "What is the total and payment status?",
];

export function SupportCopilot({
  messages,
  disabled,
  loading,
  latestDelayCategory,
  isDelayed,
  onAsk,
}: SupportCopilotProps) {
  const [question, setQuestion] = useState("Where is my order and why is it late?");

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || disabled || loading) return;
    onAsk(trimmed);
  };

  return (
    <div className="mission-card p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Bot className="w-4 h-4 text-red-500" aria-hidden="true" />
          <h2 className="text-sm font-bold tracking-tight">Grounded AI Support Copilot</h2>
        </div>
        <span
          className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
            isDelayed
              ? "bg-amber-500/15 text-amber-400 border-amber-500/40"
              : "bg-emerald-500/15 text-emerald-400 border-emerald-500/40"
          }`}
        >
          {latestDelayCategory}
        </span>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => setQuestion(p)}
            className="px-2.5 py-1 rounded-full text-xs mission-inset hover:border-red-500/60 transition cursor-pointer"
          >
            {p}
          </button>
        ))}
      </div>

      <div className="h-[220px] overflow-y-auto flex flex-col gap-2.5 pr-1 mission-inset p-3">
        {messages.length === 0 ? (
          <p className="text-xs text-muted m-auto text-center max-w-xs">
            Every answer calls live read-only tools against PostgreSQL &amp; the location store — never inventing a status.
          </p>
        ) : (
          messages.map((m) => (
            <div
              key={m.id}
              className={`rounded-xl px-3 py-2 text-xs leading-relaxed max-w-[92%] ${
                m.role === "user"
                  ? "self-end bg-red-600 text-white"
                  : "self-start bg-black/20 border border-[var(--border-subtle)]"
              }`}
            >
              <p className="m-0">{m.text}</p>
              {m.role === "assistant" && (m.status || (m.tools && m.tools.length > 0)) && (
                <div className="flex flex-wrap gap-1 mt-2">
                  {m.status && (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 font-mono text-[10px]">
                      status={m.status}
                    </span>
                  )}
                  {m.tools?.map((t) => (
                    <span
                      key={t}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-500/20 text-muted font-mono text-[10px]"
                    >
                      <Wrench className="w-2.5 h-2.5" aria-hidden="true" />
                      {t}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      <form onSubmit={handleSubmit} className="flex gap-2">
        <label htmlFor="copilot-input" className="sr-only">
          Ask grounded AI support
        </label>
        <input
          id="copilot-input"
          type="text"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="Ask about order status, ETA, or delay reason…"
          className="flex-1 px-3 py-2 rounded-lg text-xs mission-inset focus:outline-none focus:ring-2 focus:ring-red-500/50"
        />
        <button
          type="submit"
          disabled={disabled || loading}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-red-600 text-white hover:bg-red-500 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Send className="w-3.5 h-3.5" aria-hidden="true" />
          {loading ? "Calling tools…" : "Ask"}
        </button>
      </form>
    </div>
  );
}
