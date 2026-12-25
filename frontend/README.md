# Tomato Live — Mission Control Frontend

React 19 + TypeScript + Vite + Tailwind CSS v4 + Leaflet + Recharts live operations dashboard connected directly to the Tomato Live backend API.

## Features
- **Live Radar Map** (Leaflet + CARTO Dark/Voyager tiles) with pulsing restaurant radar, dropoff beacon, live rider markers, and GPS breadcrumb trail
- **5× Concurrent Accept Race Visualizer** firing simultaneous `POST /accept` requests and animating `1 × 200 WINNER` vs `4 × 409 BLOCKED` with per-request latency
- **Real-Time Telemetry Charts** (Recharts) for live ETA countdown and GPS ping round-trip latency
- **Signed Payment Webhook Lab** using browser Web Crypto HMAC-SHA256 + forged webhook `401` test
- **Grounded AI Support Copilot** displaying real read-only tool call traces and delay classifications
- **Adaptive Light / Dark Theme** with backend URL switcher (defaults to your live Railway API)

## Run Locally

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173`.

## Build for Production (Vercel / Netlify)

```bash
npm run build
```

Set `VITE_API_BASE_URL` to your deployed backend URL (`https://tomato-live-backend-production-1282d3ea.up.railway.app`).
