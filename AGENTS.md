# Dead Reckoning: notes for agents

A browser flight simulator in plain JavaScript with three.js, built by Vite. There is no server side.

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the stack, which threads do what, where the data comes from, how to
  debug, and a line on every file. **Start here.**
- [docs/WORLD.md](docs/WORLD.md): how the terrain, airfields, cities and sound are made, how to bake the data again,
  and what the licenses ask for.
- [docs/PLAYING.md](docs/PLAYING.md): every control and what each craft does. Keep it true when you change one.
- [TODO-visuals.md](TODO-visuals.md): the visual backlog.

## Rules

- **Merging to `main` deploys** to <https://flight.bluevista.dev> (`compose.server.yaml`: no published port, just
  labels for a Traefik proxy). Work on a branch and open a pull request.
- **This repo is public.** Nothing private in commits or pull requests.
- **Credits must stay.** A new data source or asset needs its credit on the title screen and in `docs/WORLD.md` or
  the `CREDITS.md` beside it.

## Commands

```bash
npm install
npm run dev        # Vite dev server
npm test           # Node's test runner, on tests/
npm run build      # a static site in dist/
npm run preview    # serve dist/
```

## Hosting a copy

There is no server side: `dist/` (about 18 MB, 11 of it the airfields, each
fetched only when it comes into view) can be served by any web server,
from the top of a domain. For a sub-path, build with
`npx vite build --base=/your/path/`.

Or build the Docker image, which builds the site and serves it with nginx on
port 80 (`Dockerfile`, `deploy/nginx.conf`):

```bash
docker build -t dead-reckoning .
docker run -d --name dead-reckoning --restart unless-stopped -p 8080:80 dead-reckoning
```

Or let Compose do both (`compose.yaml`):

```bash
docker compose up -d --build
```

For a sub-path, add `--build-arg BASE=/your/path/` to the build and proxy that
path to the container; with Compose, set `BASE` (and `PORT`, 8080 unless you
say otherwise) in the environment or in a `.env` file. `/healthz` answers
`ok`. Put TLS in front with whatever reverse proxy the server already runs.

The server only hands out the game. Each player's browser fetches terrain,
imagery and building tiles straight from the services named in the credits.
