# BenchForge HIL — Web Console

Next.js 15 (App Router, standalone output) + React 19 + TypeScript strict +
Tailwind CSS 4 (`@tailwindcss/postcss`, class-based dark mode) + TanStack Query
+ Zustand + Framer Motion. Canvas telemetry traces (no chart library).

## Run
```bash
cp .env.example .env.local   # NEXT_PUBLIC_API_URL=http://localhost:8000
npm install
npm run dev                  # 0.0.0.0:$PORT (default 3000)
npm run build && npm start   # standalone production build
```
Docker: `docker build --build-arg NEXT_PUBLIC_API_URL=https://api.example.com -t benchforge-web .`
(`NEXT_PUBLIC_*` is baked in at build time.) Container binds `0.0.0.0:$PORT`.

## Notes
- All data comes from the API in `packages/contracts/CONTRACTS.md`; no seed/fake data in the UI.
- Auth tokens persist in `localStorage` (`benchforge.auth`); the API client refreshes on 401
  (single-flight) and redirects to `/login` if refresh fails.
- Bench console streams `WS /ws/benches/{id}?token=`, answers `{type:ping}` with `{type:pong}`,
  reconnects with exponential backoff, and renders from a 4,800-frame ring buffer.
