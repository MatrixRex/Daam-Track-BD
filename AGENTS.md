# Daam Track BD — Agent Guide

## Project
Bangladesh commodity price tracker. React + Vite + DuckDB WASM frontend, Python scraper (Chaldal + Shwapno).

## Commands (from root)
- `pnpm dev` — start dev server (auto-selects available port)
- `pnpm build` — production build (outputs `dist/`)
- `pnpm lint` — ESLint (only check; no typecheck in this repo)
- `pnpm preview` — preview production build (auto-selects available port)
- `pnpm scrape` — run scraper locally into `public/` (both stores; `--sources chaldal,shwapno` to pick)
- `pnpm scrape:push` — scrape locally and push directly to remote `database` branch
- `python generate_fake_data.py` — populate `public/data/` with 10yr synthetic data (needed before `pnpm dev` to see charts)

## Architecture
- **Dual-branch data system**: `main` = app code, `database` = Parquet/JSON data only
- CI checks out `database` branch **into `public/`** so scraper writes there, then commits back to `database`
- In dev, `public/` is intentionally gitignored — run `generate_fake_data.py` to create local test data
- **DevSourceToggle**: "Use Remote Data" toggle in dev mode (saves to localStorage, reloads page)
- Data URL logic in `src/config.js`: production → raw GitHub `database` branch; dev → local `BASE_URL` or remote if toggled

## Data format
- Prices: Parquet files partitioned by year at `data/prices/year=YYYY/data.parquet`
- Parquet columns are fixed: `date, name, price, unit, category, image` (released frontends read them; don't add or retype)
- Series index: `data/meta.json` — array of `{name, category, unit, image, price}`, one per series
- Product index: `data/catalog.json` — product → size variants → one series per store; the app falls back to `meta.json` without it
- `data/source_status.json` — last attempt/success per store
- `data/sources/shwapno_registry.json` — fixes each Shwapno SKU's series name, so renames don't split history
- `data/match_candidates.json` — near-matches across stores that were not merged, for review
- Images: served from `database` branch at `images/{hash}.webp`
- DuckDB WASM loads all years in parallel on app init, registers as `prices/year_YYYY.parquet`

## Scraper (`scraper/`)
```bash
pip install -r requirements.txt
python main.py                        # scrape both stores and rebuild the catalog
python catalog.py --data-dir ../public/data   # rebuild meta.json + catalog.json only
python matching/selftest.py           # size parser / matching checks
python fetch_categories.py            # refresh Chaldal categories.json
python fetch_shwapno_categories.py    # refresh shwapno_categories.json
```
- Each store lives in `sources/`; one failing doesn't block the others. The run fails only if all fail, and then writes nothing
- Shwapno uses the site's JSON feed at ~1 request/second, no cookies (a full run takes ~12 minutes). `shwapno_category_map.json` maps its categories onto Chaldal's
- Only exact matches (same words after normalizing, same size, same packaging) merge across stores. Promo packs and approximate weights never merge
- Fix matches in `matching/overrides.json` (entries are series names): `merge_variants` / `merge_products` / `never_merge` are lists of name lists, `split` is a list of names; `synonyms`, `noise` and `packaging` tune matching
- A store is "stale" after 14 days without any price change or 3 days without a successful scrape
- When stores differ on a date, the chart shows the cheaper non-stale price
- GitHub Action runs daily (2:30 PM Dhaka, 11 PM fallback)

## Conventions
- No TypeScript — plain JSX only
- Tailwind CSS v4 with `@theme` + `@custom-variant dark` (class-based dark mode)
- Styling: warm cream/blue light theme, purple dark theme
- ESLint with `react-hooks` + `react-refresh` plugins; ignores `dist`
- No test framework configured
- Deploy: push tag `v*` → GitHub Pages (CNAME: `daam.pro.bd`)

## Gotchas
- `catalog.json` is the search index; `meta.json` and it are derived — rebuild with `scraper/catalog.py`, never edit by hand
- `public/` is gitignored on `main` (local test data only); scraped data lives on the `database` branch in CI
- Remove `public/data/` before regenerating if the data schema changes
- `useDuckDB` hook is a singleton — initializes once per page load; data source change triggers reload
- `Data Fix`: manual workflow `fix_data.yml` runs `scraper/fix_data.py` on `database` branch

## Self-Hosted Runner (`C:\actions-runner`)
- Scrapes run daily on the local self-hosted runner (`runs-on: self-hosted`)
- **Autostart**: Automatically launches silently on PC start / Windows user logon via `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (`start-runner.ps1`)
- **Status check**: Run `C:\actions-runner\status-runner.cmd` to check local process and GitHub status
- **Stop runner**: Run `C:\actions-runner\stop-runner.cmd`
- **Start runner**: Run `C:\actions-runner\start-runner.cmd`
- **Event log**: `C:\actions-runner\runner-events.log`
