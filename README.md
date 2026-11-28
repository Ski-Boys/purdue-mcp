# purdue-mcp

One MCP server for **Purdue University (West Lafayette) data** — dining menus, live gym and library occupancy, the course catalog, historical grade distributions, Banner 9 live seats and personal schedules, Simple Syllabus, CityBus real-time GPS & ETAs, campus closures/parking/accessibility, IT status, campus events, student orgs, library hours & workshops, athletics rosters & schedules, news, and weather. Point any MCP client (Claude Code, Claude Desktop, Cursor, …) at it and ask "what's for dinner at Wiley", "how busy is WALC", or "when's the next bus from the PMU".

**70 tools across 25 sources.**

Most tools read public, unauthenticated Purdue data. For Banner 9, UniTime Scheduling, and Simple Syllabus, optional **Microsoft Entra SSO** authentication (`purdue-mcp-auth` or `PURDUE_ENTRA_*`) is supported. All read tools are strictly read-only; UniTime writes are disabled by default (`PURDUE_MCP_ALLOW_WRITES=true`), never perform standalone drops, and require a two-phase `preview_*` → `apply_*` single-use confirmation token. Brightspace LMS coursework stays out of scope (use [`RohanMuppa/brightspace-mcp-server`](https://github.com/RohanMuppa/brightspace-mcp-server) for Brightspace).

> Unofficial and community-run. Not affiliated with, endorsed by, or operated by Purdue University.

## Install

**Terminal / application CLI**

```bash
npx -y -p purdue-mcp@latest purdue-data list
npx -y -p purdue-mcp@latest purdue-data schema dining_menu
npx -y -p purdue-mcp@latest purdue-data call dining_menu '{"location":"Wiley","meal":"Lunch"}'
```

`list` and `schema` print JSON. `call` prints the MCP tool result as JSON and exits
nonzero on tool errors. No shell command is passed through to a Purdue tool.

The CLI ships alongside the existing MCP transports; publish this package version
before using the `@latest` commands above.

**Claude Code**

```bash
claude mcp add purdue -s user -- npx -y purdue-mcp@latest
```

**Codex CLI**

```bash
codex mcp add purdue -- npx -y purdue-mcp@latest
```

**Cursor / Claude Desktop / Windsurf** — merge into the client's MCP config:

```json
{
  "mcpServers": {
    "purdue": {
      "command": "npx",
      "args": ["-y", "purdue-mcp@latest"]
    }
  }
}
```

The `@latest` tag re-resolves the newest version on every launch, so it stays
current on its own. Needs Node 20+. No API key is needed for public tools.

Config paths, VS Code, offline/global install, and troubleshooting are in
[install.md](install.md).

### Let an agent install it

Paste this into any coding agent:

> Install the `purdue-mcp` MCP server for me — Purdue University data (dining
> menus, live gym & library occupancy, courses, grades, real-time bus times,
> campus parking/closures, events, athletics, library hours, weather, and optional
> read-only Banner 9 / Simple Syllabus via Entra SSO). On npm as `purdue-mcp`,
> needs Node 20+, no API key for public tools.
> Detect my MCP client and register it with `npx -y purdue-mcp@latest` as the
> command, using the `@latest` tag so it stays current. Then verify it connects
> and tell me which tools it exposes.
> Full instructions: https://raw.githubusercontent.com/sharziki/purdue-mcp/main/install.md

### Or run from source

```bash
git clone https://github.com/sharziki/purdue-mcp && cd purdue-mcp
npm install && npm run build
```

## Optional Auth & Browser Configuration

### Purdue Microsoft Entra SSO (`purdue-mcp-auth`)

Banner 9 (`banner_terms`, `course_availability`, `section_details`, `my_schedule`, `my_registration_status`) and Simple Syllabus (`course_syllabus`) require a Purdue Microsoft Entra SSO session. All Banner 9 and Simple Syllabus tools are **strictly read-only** (zero add/drop/submit endpoints). Brightspace coursework/LMS remains out of scope in [`RohanMuppa/brightspace-mcp-server`](https://github.com/RohanMuppa/brightspace-mcp-server).

Authenticate interactively or check status with the bundled CLI:

```bash
npx -y -p purdue-mcp@latest purdue-mcp-auth status
npx -y -p purdue-mcp@latest purdue-mcp-auth login --headed        # interactive browser login + MFA
npx -y -p purdue-mcp@latest purdue-mcp-auth login --service banner
npx -y -p purdue-mcp@latest purdue-mcp-auth logout
```

Or configure non-interactive / TOTP-automated login via environment variables:

| Variable | Purpose |
| --- | --- |
| `PURDUE_ENTRA_USERNAME` | Purdue username or `@purdue.edu` email (optional when using `--headed`). |
| `PURDUE_ENTRA_PASSWORD` | Purdue password (optional when using `--headed`). |
| `PURDUE_ENTRA_TOTP_SECRET` | Base32 TOTP secret or `otpauth://totp/...` URI for automated MFA codes. |
| `PURDUE_ENTRA_REMEMBER_MFA` | `"true"` (default) or `"false"` — whether to check "don't ask again" on MFA/KMSI prompts. |
| `PURDUE_ENTRA_HEADLESS` | `"true"` (default when username + password + TOTP are set) or `"false"`. |
| `PURDUE_ENTRA_KEY` | Optional hex/base64 AES-256-GCM key override for encrypting `~/.cache/purdue-mcp/entra-session.enc.json`. |
| `PURDUE_MCP_ALLOW_WRITES` | `"false"` (default) or `"true"` — enables guarded `apply_course_requests` and `apply_schedule_change` after explicit `preview_*` confirmation (standalone drops are never supported). |

Sessions are encrypted at rest with AES-256-GCM in `~/.cache/purdue-mcp/entra-session.enc.json` (key in `~/.cache/purdue-mcp/session.key` unless `PURDUE_ENTRA_KEY` is set) with a persistent browser profile in `~/.cache/purdue-mcp/entra-profile/`. If Microsoft Authenticator number matching is required, the tool/CLI surfaces the exact 2-digit number and enforces a 5-minute cooldown between automated MFA triggers.

> **HTTP server note:** If running `purdue-mcp-http` on a non-loopback `HOST` with `PURDUE_ENTRA_*` credentials set, restrict network access (it logs a startup warning because the HTTP transport has no built-in client auth).

### Browser Backend & HTTP Stack (CloakBrowser)

Every outbound Purdue / upstream HTTP request across all 25 sources (`browserFetch`) and browser-backed flows (`purdue-mcp-huddle`, `purdue-mcp-auth`, UniTime) run through [CloakBrowser](https://cloakbrowser.dev) stealth Chromium (`playwright-core`) and resolve in this order:

| Variable | Purpose |
| --- | --- |
| `PURDUE_MCP_CDP_URL` | Connect to an existing remote/local DevTools endpoint (`ws://`, `wss://`, `http://`, or `https://`) via `connectOverCDP` instead of launching CloakBrowser locally. |
| `CLOAKBROWSER_LICENSE_KEY` | Use CloakBrowser stealth Chromium (also auto-selected when a CloakBrowser binary or `~/.cloakbrowser/license.key` is cached via `npx cloakbrowser login`, or `CLOAKBROWSER_BINARY_PATH` is set). |
| `CLOAKBROWSER_BINARY_PATH` | Optional path to a local CloakBrowser stealth Chromium executable. |
| `CLOAKBROWSER_CACHE_DIR` | Directory holding cached CloakBrowser binaries and `license.key` (default `~/.cloakbrowser`). |

## Tools

### Dining — Purdue HFS dining API

| Tool | What it answers |
| --- | --- |
| `dining_locations` | Every dining court / Quick Bites / On-the-GO!, open right now or next meal time |
| `dining_nearby` | "I am at X, where should I eat?" — nearest open locations with walk time and meal-swipe/dining-dollar flags |
| `dining_menu` | Full menu for a location and date, by meal and station, with vegan/vegetarian/allergen filters |
| `dining_find_item` | "Who's serving chicken tenders today?" — searches every dining court at once |
| `dining_item_nutrition` | Full nutrition panel for any menu item |
| `dining_line_length` | Crowdsourced live line-length reports (populated around peak meal hours) |

### Registration & Syllabi — Banner 9 & Simple Syllabus (Entra SSO)

| Tool | What it answers |
| --- | --- |
| `banner_terms` | Terms available in Banner 9, newest first (open vs. view-only) |
| `course_availability` | **How many seats are actually open right now** in each section, with waitlists, CRNs, meeting times, instructors |
| `section_details` | Seats, waitlist, prerequisites, restrictions, and course description for one CRN — "why can't I register for this" |
| `my_schedule` | Strictly read-only enrolled class schedule, CRNs, credit hours, meeting times, and instructors for a term |
| `my_registration_status` | Strictly read-only registration eligibility, time tickets, PIN requirement, and holds for a term |
| `my_student_profile` | Strictly read-only Student Self-Service profile: academic standing, overall GPA, earned/registered hours, time tickets, and holds |
| `unitime_sessions` | Available UniTime academic sessions, campuses, and modes (Course Requests vs. Scheduling Assistant) |
| `my_course_requests` | Strictly read-only UniTime Course Request Form (CRF): priority courses, alternatives, substitutes, waitlist flags, and total credits |
| `my_advisor_recommendations` | Strictly read-only UniTime Advisor Course Recommendations, notes, credit hours, and key dates (PIN redacted by default) |
| `my_unitime_schedule` | Strictly read-only UniTime Scheduling Assistant class list, CRNs, meeting times, grade modes, and approval status |
| `my_unitime_preferences` | Strictly read-only UniTime scheduling preferences (modality, schedule gaps) and per-course section/professor checkboxes |
| `plan_schedule` | Conflict-free schedule builder combining live Banner 9 seats, BoilerGrades instructor GPAs, and time/professor preferences |
| `preview_course_requests` | Dry-run preview of UniTime CRF updates (courses, Free Time blocks, global & section/professor preferences) issuing a single-use `confirm_token` |
| `apply_course_requests` | Guarded write: submits a `preview_course_requests` plan (requires `PURDUE_MCP_ALLOW_WRITES=true` + anti-drift/zero-drop checks) |
| `preview_schedule_change` | Dry-run preview for Scheduling Assistant `add_course` or atomic `swap_section` with live seat/conflict/restriction checks (no standalone drop) |
| `apply_schedule_change` | Guarded write: executes a `preview_schedule_change` plan (requires `PURDUE_MCP_ALLOW_WRITES=true`, anti-drift, zero-drop rollback) |
| `course_syllabus` | Strictly read-only Simple Syllabus & Course Insights archive lookup by course (instructor, description, grading policy, textbooks, schedule, URLs, and Course Insights doc IDs) |
| `course_insights_search` | Search Purdue Course Insights (`sswis.mypurdue.purdue.edu/CourseInsights/`) by course or instructor for archived PDF/DOCX syllabi and course pages |
| `course_insights_read` | Download and extract readable text (grading weights, exams, textbooks, attendance) from a Course Insights PDF, DOCX, or page by `doc_id` |

### Academics & Grades — Purdue.io & BoilerGrades

| Tool | What it answers |
| --- | --- |
| `list_terms` | Term codes and date ranges, newest first |
| `list_subjects` | Every subject code (CS, MA, ENGR, …) |
| `search_courses` | Courses by subject, number, or title keyword — with descriptions and credit hours |
| `course_sections` | CRNs, section types, meeting days/times, rooms, and instructors for a term |
| `find_building` | Resolve a building code or name, e.g. `LWSN` → Lawson Computer Science Bldg, `BHEE` → Electrical Engineering Bldg |
| `course_grades` | Historical Purdue grade distributions, section-weighted GPA, %A, and %DFW by course or instructor (BoilerGrades, Summer 2016–Spring 2026) |
| `boilerclasses_search` | Search BoilerClasses with GenEd (`BSS`, `HUM`, `IL`, `OC`, `QR`, `SCI`, `STS`, `WC`), min/max GPA, credit/level, or semantic topic search |
| `boilerclasses_course` | Detailed BoilerClasses breakdown: per-professor GPA trends, recent offerings, and section timings |
| `rmp_search_professors` | Search Purdue West Lafayette professors on RateMyProfessors for ratings, difficulty, retake %, tags, and links |
| `rmp_professor_reviews` | Read RateMyProfessors student reviews and course-filtered comments for a Purdue professor |

### Campus Operations, IT & Safety

| Tool | What it answers |
| --- | --- |
| `it_service_status` | Live Purdue IT service status (Brightspace, myPurdue, BoilerKey, PAL3.0/eduroam, VPN, printing) plus RCAC HPC outages & maintenance (Scholar, Anvil, Bell, Gilbreth, Data Depot) |
| `campus_closures` | Active road, sidewalk, and bike-lane construction closures plus winter weather / snow route alerts |
| `campus_parking` | Surface parking lots (A/B/C/R/UV permits & snow routes), ParkMobile metered spots, ADA spaces, parking notices, and visitor/EV/student guides |
| `campus_accessibility` | Accessible building entrances and nearby ADA parking spaces by building code or name |
| `campus_emergency_status` | Official Purdue West Lafayette and Indianapolis operational / emergency status banner |

### Facilities & Spaces

| Tool | What it answers |
| --- | --- |
| `recwell_occupancy` | Live headcount and % capacity for all 37 counted RecWell spaces — "how busy is the CoRec right now" |
| `space_occupancy` | Live floor-by-floor crowding & headcounts for libraries (including WALC 2nd Floor Open Computers) and dining courts via Waitz |
| `library_hours` | Today's hours and open/closed status for every library (`WALC`, `HSSE`, `HIKS`, `MATH`, `VETM`, …), or the full week |
| `library_events` | Upcoming Purdue Libraries workshops, Knowledge Lab sessions, GIS/data talks, and remaining registration seats |
| `union_building_hours` | Operating hours for Purdue Memorial Union (PMU), Stewart Center (STEW), Krach Leadership Center (KRACH), plus Purdue Surplus Store and Central Lost & Found |

### Campus life

| Tool | What it answers |
| --- | --- |
| `search_events` | Official university calendar — lectures, athletics, career fairs, deadlines |
| `search_student_orgs` | ~1,200 student orgs, searched by what someone is *into* — typo-tolerant, understands campus synonyms, reads full descriptions. `include_links` returns each club's email, website and socials |
| `student_org_profile` | One org in full: mission, contact email and phone, website and every social account, categories, whether it's taking members, next events |
| `search_club_events` | Upcoming club events: callouts, socials, meetings — same search, plus filters for host org, theme, category, free food/free stuff, and date window |
| `club_event_details` | One club event in full: complete description, street address and coordinates, perks, RSVP count and spots left |
| `boilerlink_categories` | The exact org/event category and theme names the two searches accept |
| `huddle_events` | Student-posted flyers from Huddle — callouts, free-food nights, tryouts and socials that never reach the official calendar. Same typo-tolerant search, plus tag/org filters and a ~2,600-event archive |
| `reddit_purdue` | What students are actually talking about on r/Purdue (unofficial; upstream RSS may occasionally rate-limit/block requests) |
| `purdue_exponent` | Purdue Exponent student newspaper — campus reporting, editorially independent (note: upstream RSS feed may occasionally lag or be blocked) |

### Athletics

| Tool | What it answers |
| --- | --- |
| `athletics_sports` | Every varsity team and its current schedule |
| `athletics_schedule` | Full season for one team — opponents, rankings, home/away, venue, results |
| `athletics_upcoming` | Next Boilermaker games across all sports, soonest first |
| `athletics_roster` | Current varsity roster for a Purdue team — jersey numbers, positions, class years, height/weight, hometown, high school, and major |

### Getting around

| Tool | What it answers |
| --- | --- |
| `bus_routes` | Every CityBus route serving campus and Greater Lafayette, noting active MyRide routes |
| `bus_stops` | Find stops by name, or the stops nearest a lat/lon |
| `bus_next_departures` | Next departures from a stop, preferring live CityBus MyRide GPS ETAs (with cancelled/off-route flags) and falling back to GTFS schedules |
| `bus_live_vehicles` | Live CityBus vehicle GPS positions, speed, heading, passenger occupancy, and amenities |
| `bus_service_alerts` | CityBus service notices, holiday schedules, and active/upcoming route interruptions |

### Exams

| Tool | What it answers |
| --- | --- |
| `course_exams` | Every scheduled exam for a course — date, time, rooms, days remaining |
| `upcoming_exams` | What is coming in the next N days, optionally only your courses |
| `exam_schedule_status` | Which term the published schedules cover, and how many exams they hold |

Purdue schedules **evening exams** at night, outside normal class meetings, and
they are what mid-semester study planning turns on; a course requiring them is
flagged in the catalog. **Final exams** are the separate end-of-term block. Both
come from the Registrar's published schedules.

```
upcoming_exams(days: 21, courses: ["MA 26100", "CS 18000"])
  → CS 18000GLD — Wed 2026-09-30 08:00p-09:00p (in 12d) · HAAS G050, …  [evening]
    MA 26100    — Mon 2026-10-05 08:00p-09:00p (in 17d) · Loeb Plyhs, … [evening]
```

### News and deadlines

| Tool | What it answers |
| --- | --- |
| `purdue_news` | Official newsroom articles, searchable |
| `academic_calendar` | First day of classes, breaks, finals week, add/drop deadlines |

### Environment

| Tool | What it answers |
| --- | --- |
| `campus_weather` | Current conditions, US Air Quality Index (AQI/PM2.5/PM10/O₃/NO₂/UV), forecast, and active NWS alerts for West Lafayette |
| `airport_weather` | Live METAR and TAF aviation weather for Purdue University Airport (`KLAF` or any ICAO station) |

Dates default to **today in the campus timezone** (`America/Indiana/Indianapolis`), so the server gives the right answer no matter where it runs.

## Data sources

| Source | Endpoint | Notes |
| --- | --- | --- |
| Purdue Dining (HFS) | `api.hfs.purdue.edu/menus/v2` | Official, public, unauthenticated |
| Purdue Banner 9 | `wl.mypurdue.purdue.edu/StudentRegistrationSsb` | Live seats, waitlist, prereqs, and strictly read-only personal schedule/status. Entra SSO authenticated (`purdue-mcp-auth`). |
| Purdue Simple Syllabus | `purdue.simplesyllabus.com` | Strictly read-only course syllabi. Entra SSO authenticated (`purdue-mcp-auth`). |
| Purdue Course Insights | `sswis.mypurdue.purdue.edu/CourseInsights` | Publicly searchable syllabus archive (PDF/DOCX/web pages; older terms require login). |
| Purdue.io | `api.purdue.io/odata` | Community-run open-source catalog mirror ([Purdue-io/PurdueApi](https://github.com/Purdue-io/PurdueApi)) |
| BoilerGrades | `boilergrades.com/api` | Historical Purdue grade distributions (Summer 2016–Spring 2026) |
| BoilerClasses | `boilerclasses.com/api` | Course catalog search, GenEd/GPA filtering, vector semantic search, instructor trends |
| RateMyProfessors | `ratemyprofessors.com/graphql` | Purdue WL professor ratings, difficulty, tags, and student reviews |
| Purdue Events | `events.purdue.edu/api/2` | Localist public API |
| Huddle | `gethuddle.social/api/firestore/events` | Student-run event app; one request returns the whole college corpus. Behind Vercel's bot challenge, so it is pulled by `purdue-mcp-huddle` on your own machine rather than fetched live — see below. |
| BoilerLink | `boilerlink.purdue.edu/api/discovery` | Anthology Engage public discovery API. Same host students use; `purdue.campuslabs.com/engage` serves it too. All ~1,200 orgs and ~1,500 upcoming events are indexed and ranked locally. |
| Purdue RecWell | `goboardapi.azurewebsites.net` (Connect2) | Live occupancy counters; account key is the one Purdue's own public widget ships |
| Waitz / Purdue OpenSeat | `waitz.io/live/purdue` | Live floor-by-floor occupancy for libraries and dining courts |
| Purdue Libraries | `calendar.lib.purdue.edu` | Springshare LibCal public hours and calendar events endpoints |
| Purdue Athletics | `purduesports.com/website-api` + `/sports/*/roster` | Official athletics site's public JSON API and roster Nuxt payload |
| Purdue Newsroom / Registrar | `purdue.edu/{newsroom,registrar}/wp-json` | WordPress REST API |
| Purdue Operations / Parking / PMU / Surplus / Emergency | `purdue.edu/{operations,operations/parking,operations/pmu,operations/surplus,emergency}/wp-json/wp/v2` + Purdue ArcGIS FeatureServers | Construction/winter closures, surface lots/meters/ADA/accessible entries, emergency banner, union & surplus hours |
| Purdue IT & RCAC | `one.purdue.edu/api/graphql` + `rcac.purdue.edu/news/rss` | IT service statuses and RCAC HPC outages/maintenance |
| Registrar exam schedules | `purdue.edu/registrar/pdf/exam/current_*.pdf` | UniTime-generated PDFs at stable `current_*` URLs, replaced in place each term. Text is extracted directly (no external PDF dependency). |
| CityBus | `bus.gocitybus.com` MyRide + GTFS | Live MyRide GPS vehicles, real-time ETAs, service alerts, and static GTFS timetable fallback |
| r/Purdue | `reddit.com/r/Purdue/.rss` | Unofficial student chatter (subject to upstream RSS rate limits) |
| Purdue Exponent | `purdueexponent.org` RSS | Independent student newspaper |
| NOAA / NWS + Open-Meteo + AWC | `api.weather.gov`, `air-quality-api.open-meteo.com`, `aviationweather.gov/api/data` | Public weather forecasts/alerts, AQI/UV, and KLAF METAR/TAF |

### Huddle needs one command from you

Huddle is the only public source here that cannot be fetched at request time. Every
plain HTTP client — curl, `fetch`, this server — gets `429` with
`x-vercel-mitigated: challenge`, whatever the headers. And the challenge is
IP-reputation gated: a real browser clears it in about a second from a home or
campus connection, and **never** clears it from a datacenter address (measured
on a VPS, which by extension rules out CI runners and any hosted mirror).

There is therefore no server anyone can run that stays fresh. So the fetch
happens on your machine, when you ask for it:

```bash
npx -y purdue-mcp-huddle          # ~4s, uses a browser you already have
```

That writes `~/.cache/purdue-mcp/huddle-purdue.json` (~2,600 events) and
`huddle_events` prefers it from then on. Nothing is installed as a service,
nothing runs in the background, and no browser profile or login is touched — a
throwaway profile opens the public events page via CloakBrowser (`playwright-core`) or `PURDUE_MCP_CDP_URL`, reads the API from inside it,
and exits.

To keep it current, put it on cron — or don't, and refresh when you care. Every
response states how old its copy is and warns past six hours. Full setup,
scheduling and troubleshooting: [`skills/purdue-huddle`](skills/purdue-huddle/SKILL.md),
which an agent can follow on your behalf.

| Where it reads from | When |
| --- | --- |
| `PURDUE_MCP_HUDDLE_MIRROR` | Set — a file path or a URL. Lets a club share one copy. |
| `~/.cache/purdue-mcp/huddle-purdue.json` | You ran the refresher. |
| A copy on this repo's `data` branch | You haven't. Refreshed by hand, often stale, and labelled "shared copy" in every response. |

Requires CloakBrowser (`CLOAKBROWSER_LICENSE_KEY`, `npx cloakbrowser login`, or `CLOAKBROWSER_BINARY_PATH`) or `PURDUE_MCP_CDP_URL`. Firefox cannot be used — it does not speak the DevTools protocol.

API responses are cached in-process with short TTLs (30s–24h depending on how fast the data moves) to stay a polite client. On disk, only optional local state is persisted under `~/.cache/purdue-mcp/`: `huddle-purdue.json` (when you run `purdue-mcp-huddle`) and encrypted Entra SSO session files (`entra-session.enc.json`, `session.key`, `entra-profile/`) when you authenticate with `purdue-mcp-auth`.

## Ruled out (investigated, no public source)

- **Laundry machine availability** — Purdue moved residence-hall laundry to CSCPay Mobile, which has no public web status page or read API. The old `washalertweb` host the community app scraped no longer resolves.
- **Parking garage live space counts** — Purdue Parking publishes surface lot/meter/ADA maps and rules (`campus_parking`), but no live per-garage occupancy counts.
- **Bursar / financial records & Brightspace LMS** — Behind myPurdue / Brightspace and out of scope (`RohanMuppa/brightspace-mcp-server` covers Brightspace).
- **Library study-room availability** — LibCal's spaces API requires OAuth credentials the library would have to issue.

## Adding a source

Each source is one file in `src/sources/` exporting a `registerX(server)` that calls `server.registerTool(...)`. Register it in `src/server.ts` (which wraps `server.registerTool` to apply read-only MCP `ToolAnnotations` automatically). Use `getJSON()` from `src/lib/http.ts` so you inherit the timeout, User-Agent, and cache.

Rules of the road:

1. **Read-only tools only.** Never register a write/mutation endpoint (even when authenticated via Entra SSO).
2. **Add unit tests** under `tests/*.test.mjs` and verify live endpoints before shipping — `npm test` runs the offline unit/exam suite, and `npm run smoke` hits live upstreams end-to-end.
3. **Be a polite client.** Sensible cache TTL, no tight polling.

```bash
npm run build
npm test        # TypeScript build + exam & unit test suites
npm run smoke   # live end-to-end check of all tools
```

## License

MIT
