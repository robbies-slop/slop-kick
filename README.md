# Spot Kick

1v1 online penalty shootout (React + Socket.io).

## Run locally
    npm install
    npm run build && npm start      # http://localhost:3001
Dev mode: `npm run dev:server` and `npm run dev:client` in two terminals (http://localhost:5173).

## Put it online (Render)
1. Create a GitHub repo and push this folder (`git init && git add . && git commit -m "Spot Kick"`, then add the remote and push).
2. On render.com: New > Blueprint > select the repo. `render.yaml` sets everything up.
3. When the deploy finishes, open the URL Render shows (free plan: it sleeps when idle and takes ~30-50 s to wake). Share it.
The free plan runs a single instance, which is what the game needs (rooms live in memory). Health check: `/healthz`.

## Optional settings (environment variables)
PORT, MAX_ROOMS (default 2000), ORIGIN (restrict cross-origin sockets), CHOICE_MS / RESULT_MS (testing only).
