# Sura API

The API behind the Sura website: accounts, inquiries, projects, tasks, chat, templates and
content. Hono on Cloudflare Workers, Supabase Postgres. Website:
[sura-frontend](https://github.com/romswel/sura-frontend).

## Run it

```
npm ci
copy .env.example .env   # fill in VAULT_KEY and SETUP_TOKEN
npm run demo             # optional practice data
npm run dev              # http://127.0.0.1:8787/api/health
```

No `DATABASE_URL`? It uses a local practice Postgres in `.data/pglite`. Nothing to install.

## Check

```
npm run check            # type checks (Node + Workers) and API tests
```

## Go live

See the website repo's [docs/SETUP.md](https://github.com/romswel/sura-frontend/blob/main/docs/SETUP.md):
create tables with `npm run db:migrate`, set secrets with `wrangler secret put`, `npm run deploy`.

More: [CLAUDE.md](CLAUDE.md) (how the code is laid out), [docs/API.md](docs/API.md) (routes and
who can call them), [docs/DATABASE.md](docs/DATABASE.md) (tables and migration rules).
