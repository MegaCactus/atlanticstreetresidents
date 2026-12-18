# 355 Atlantic Street maintenance record

A residents' record of maintenance at Atlantic Station, 355 Atlantic Street, Stamford, CT, compiled from the building's own notices and from tickets and reports residents have shared. The data lives in data/incidents.json and in the Worker's store.

Nothing here identifies a unit or a person. Resident tickets are shown by month and floor range only.

## Files

- `index.html`, `submit.html`: the site, served by GitHub Pages.
- `data/incidents.json`: the archived record. Each row has a fixed `id`, so its link never changes.
- `api/worker.js`: the Cloudflare Worker behind api.atlanticstreetresidents.com. It also answers a few paths on the site's own address (below).
- `api/gen-site.mjs`: copies the parts of `index.html` that the Worker needs into `api/worker.js`. Run `node api/gen-site.mjs` after changing `index.html`, and `node api/gen-site.mjs --check` to see whether the copy is current.
- `og.png`: the picture shown when a link to the site is shared.

## Pages the Worker serves on atlanticstreetresidents.com

Each needs a route on the Worker in the Cloudflare dashboard. A route also matches the query string, so the patterns end in `*`.

| Route pattern | What it serves |
| --- | --- |
| `atlanticstreetresidents.com/entry/*` | A page per entry, at the address the log links each title to. |
| `atlanticstreetresidents.com/archive*` | `/archive/`: every entry as plain HTML, grouped by year. |
| `atlanticstreetresidents.com/water-interruptions*` | `/water-interruptions/`: the water interruptions report, built from the record on each request. |
| `atlanticstreetresidents.com/sitemap.xml` | The sitemap: the homepage, the two pages above and every entry. |
| `atlanticstreetresidents.com/index.html*` | A permanent redirect to `/`, keeping `?lang=` and filters. |
| `atlanticstreetresidents.com/` (optional) | The homepage with the latest entries and an update time written into the HTML. The Worker keeps one built copy and rebuilds it when the record, the day or `index.html` changes. |

Without a route the site still works: GitHub Pages answers instead, `index.html` carries three entries and a link to the archive, and `sitemap.xml` here is the fallback. Plain `http://` addresses are sent to `https://` by Cloudflare's "Always Use HTTPS" setting; the Worker does the same for the paths it answers.

## Dates on entry pages

An entry page shows two kinds of date: when the incident happened, and when the entry was first put on this site or last changed. The second kind is only shown where it is known. Rows in `data/incidents.json` were first published on 2026-09-03 (`BASE_PUBLISHED` in the Worker, with the two later edits in `BASE_CHANGED`); an entry added or changed from now on is stamped with the day it happened. Entries that went live before the stamps existed show no publication date.

`BASE_ROWS` is the number of rows in `data/incidents.json` that those dates apply to. If rows are ever appended to that file, leave `BASE_ROWS` as it is so the new rows are not given the 2026-09-03 date.
