# Alert Methodology — Canonical Reference (Charqueadas - RS)

> **Status: NORMATIVE.** This document is the single source of truth for how
> meteorological alerts are **collected, filtered, classified, colored,
> deduplicated, aggregated, and delivered** in this repository. It describes the
> behavior implemented in `src/` today. **Any code change that alters alert
> behavior MUST update this document in the same change**, and unit tests must
> lock the new behavior before merge.
>
> Last verified against source on 2026-09-21.

---

## Table of Contents

1. [Pipeline Overview](#1-pipeline-overview)
2. [Severity Model & Color System](#2-severity-model--color-system)
3. [Coverage & Geographic Filtering](#3-coverage--geographic-filtering)
4. [Thresholds & Configuration](#4-thresholds--configuration)
5. [Detection Rules](#5-detection-rules)
6. [Normalized Event Schema](#6-normalized-event-schema)
7. [Deduplication, Aggregation & Ordering](#7-deduplication-aggregation--ordering)
8. [Delivery Lifecycle & Statefulness](#8-delivery-lifecycle--statefulness)
9. [Message Formatting & Presentation](#9-message-formatting--presentation)
10. [Error Containment Guarantees](#10-error-containment-guarantees)
11. [Implementation Map](#11-implementation-map)
12. [Rules for Future Code](#12-rules-for-future-code)

---

## 1. Pipeline Overview

Alerts are produced by a fixed pipeline. Each stage has exactly one owning module;
never duplicate a stage's responsibility elsewhere.

```
┌───────────────────────── DATA SOURCES ─────────────────────────┐
│  INMET active warnings   INMET 5-day forecasts   Defesa Civil  │
│  (avisos/ativos)         (previsao/{ibge})       RS GraphQL    │
│       │                        │                     │ telemetry│
│  getRegionalRiskWarnings  getRegionalForecasts  getDefesaCivil │
│  (inmet_client.js)        (inmet_client.js)     Telemetry      │
│                                                 (defesa_civil_client.js)
└──────────────┬─────────────────────┬───────────────┬───────────┘
               ▼                     ▼               ▼
        ┌─────────────────────────────────────────────────┐
        │  evaluateHighRisksIn24hWindow (risk_analyzer.js) │
        │  1. geographic + time-window + severity gating   │
        │  2. normalization to canonical event schema      │
        │  3. in-cycle deduplication                       │
        └───────────────────────┬─────────────────────────┘
                                ▼
        ┌─────────────────────────────────────────────────┐
        │  createAlertDispatcher                         │
        │  (src/monitoring/monitor_service.js)             │
        │  cross-cycle suppression of already-active keys  │
        │  persisted keys + alert_logs row per dispatch    │
        └───────────────────────┬─────────────────────────┘
                                ▼
        ┌─────────────────────────────────────────────────┐
        │  WeatherTelegramBot (src/bot/telegram_bot.js)    │
        │  aggregateRiskEvents → formatHighRiskAlert →     │
        │  splitTelegramMessage → sendToAdmins             │
        │  + admin dispatch (action:dispatch_send)         │
        │    → renderAlertEmail → EmailService.send        │
        └─────────────────────────────────────────────────┘
```

- The background loop (`startMonitoringService`) runs `performRegionalRiskMonitoring`
  every cycle (default **15 min**) and dispatches through the stateful dispatcher.
- `/alertas` (and the "🚨 Alertas Ativos" button) runs the same
  `performRegionalRiskMonitoring` on demand with delivery disabled, so an
  operator query always applies the same thresholds as the background service.
- The standalone CLI (`scripts/monitor_regional_risks.js`) is a **report-only**
  tool: it prints warnings and forecast risks without severity thresholds,
  deduplication state, or Telegram delivery. It is not part of the alert path.
- Every cycle is persisted to SQLite via `logMonitorCycle`, and every
  **delivered** event via `logAlert` (`src/model/log_database.js`) — the
  dispatcher writes the alert row, so a scan that only re-detects an already
  active event adds no rows.

---

## 2. Severity Model & Color System

### 2.1 Canonical Tiers

All alert logic operates on four canonical tiers defined in
`SEVERITY_LEVELS` (`src/monitoring/risk_analyzer.js`):

| Tier | Rank | Meaning | Circle |
| :--- | :---: | :--- | :---: |
| `OFF` | 0 | Source disabled — never evaluated | 🚫 |
| `YELLOW` | 1 | Perigo Potencial / Atenção (moderate) | 🟡 |
| `ORANGE` | 2 | Perigo / Alerta (severe) | 🟠 |
| `RED` | 3 | Grande Perigo / Alerta Máximo (extreme) | 🔴 |
| `UNKNOWN` | 4 | Unrecognized source (color/severity/summary outside vocabulary) — treated as red-equivalent, always fires, flagged `❓ NÃO CLASSIFICADO` and recorded in `unknown_alert_sources` (`migrations/004`, `src/model/log_database.js:505` `logUnknownAlert`) | ❓ |

An event fires when `rank(event.tier) >= rank(configured threshold)` for its
source, with `UNKNOWN` (`4`) outranking `RED` so unrecognized sources never miss. A threshold of `OFF` (rank 0) disables that source entirely.

### 2.2 Tier Normalization

`normalizeSeverityTier(tier)` maps operator input to a canonical tier using
**exact** (case-insensitive) matching:

| Canonical tier | Accepted inputs |
| :--- | :--- |
| `RED` | `red`, `vermelho`, `grande perigo`, `extremo` |
| `ORANGE` | `orange`, `laranja`, `perigo`, `alerta` |
| `YELLOW` | `yellow`, `amarelo`, `perigo potencial`, `atencao`, `atenção` |
| anything else | `OFF` |

### 2.3 Tier Derivation per Source

Each source derives its events' tiers differently:

| Source | Tier derivation |
| :--- | :--- |
| `INMET_OFFICIAL_WARNING` | From the official warning itself: `aviso_cor === '#FF0000'` or `'#F80703'` (red variant observed live on 2026-09-09) or `severidade` contains `grande perigo`/`extremo` → `RED`; else `aviso_cor === '#F96602'` or `severidade` contains `perigo` without `potencial` → `ORANGE`; otherwise default `YELLOW`. The system never upgrades or downgrades INMET's own classification. |
| `FORECAST_ANALYSIS` | From the analyzer gradings: `HIGH` → `RED`, `MODERATE` → `ORANGE`, `LOW` → `YELLOW`. |
| `DEFESA_CIVIL_RS` | Hard-coded measurement thresholds produce `RED` or `ORANGE` directly (see §5.3). Defesa Civil telemetry currently emits **no YELLOW events**, so a `YELLOW` threshold behaves like `ORANGE` for this source in practice. |

### 2.4 Emoji Mapping

Warning emoji comes from `getAlertEmoji(warning)` (`src/clients/inmet_client.js`),
checked in this order:

| Priority | Match condition (`aviso_cor` upper-cased, `severidade` lower-cased) | Emoji |
| :---: | :--- | :---: |
| 1 | `#FF0000` or `#F80703`, or contains `grande perigo` / `extremo` | 🔴 |
| 2 | `#F96602` or `#FFA500`, or contains `perigo` but not `potencial` | 🟠 |
| 3 | `#FFFE00` or `#FFFF00`, or contains `potencial` / `moderado` | 🟡 |
| 4 | fallback (unrecognized) | ⚪ |

Forecast-analysis events use the fixed mapping `HIGH`→🔴, `MODERATE`→🟠,
`LOW`→🟡. Defesa Civil events carry their emoji explicitly (🔴/🟠).

### 2.5 Presentation Badges

Human-readable badges come from `renderSeverityBadge(severity)`
(`src/bot/telegram_bot.js`). Matching order matters:

| Priority | Match condition | Badge text |
| :---: | :--- | :--- |
| 1 | `RED`, or contains `grande perigo`, `máximo`, `extremo`, `red`, `high` | `🔴 GRANDE PERIGO (CRÍTICO)` |
| 2 | `YELLOW`, or contains `potencial`, `amarelo`, `yellow`, `atenção`, `low` | `🟡 PERIGO POTENCIAL (MODERADO)` |
| 3 | `ORANGE`, or contains `perigo`, `laranja`, `orange`, `alerta`, `moderate` | `🟠 PERIGO (SEVERO)` |
| 4 | fallback | `🟢 NORMAL / MONITORAMENTO` |

Inside broadcast messages the badge is resolved through
`getEventAlertTier(event)`: the event's `colorTier` wins when it normalizes to a
non-`OFF` tier; only then does the free-text `severity` field get parsed.

### 2.6 Official INMET Reference Values

For context (not enforced in code): INMET's color codes correspond to
**Perigo Potencial** `#FFFE00` (rain 20–30 mm/h, winds 40–60 km/h),
**Perigo** `#F96602` (rain 30–60 mm/h, winds 60–100 km/h, hail), and
**Grande Perigo** `#FF0000` (rain > 60 mm/h, winds > 100 km/h, major flooding).
The authoritative project tables are §2.3–§2.5 above; if INMET ever changes its
palette, update §2.3/§2.4 and the tests together.

---

## 3. Coverage & Geographic Filtering

### 3.1 Center Point

- **Charqueadas - RS**, IBGE geocode `4305355`, approx. lat `-29.95`, lon `-51.62`.

### 3.2 Municipality Catalog

The monitored universe is the static catalog
`CHARQUEADAS_SURROUNDING_CITIES_100KM` (`src/clients/inmet_client.js`): 38
municipalities with pre-computed distances and rings. IBGE codes were verified
against `servicodados.ibge.gov.br` on 2026-09-09 (corrected: Taquari `4321303`,
Mariana Pimentel `4311981`, Sertão Santana `4320552`, Teutônia `4321451`,
Estrela `4307807`, Santa Cruz do Sul `4316808`):

| Ring | Distance band |
| :--- | :--- |
| Centro Alvo | 0 km (Charqueadas) |
| Zona Imediata | < 25 km |
| Zona Intermediária | 25–50 km |
| Anel Externo | 50–100 km |

`getSurroundingCities(radiusKm)` returns catalog entries with `distKm <= radiusKm`.
Configurable radii in the bot UI are **25 / 50 / 75 / 100 km**; the default is 50 km.
Adding municipalities means editing the catalog array — there is no runtime
discovery of cities.

### 3.3 Warning-to-City Matching

INMET's `/avisos/ativos` endpoint returns warnings for all of Brazil. A warning
is regional (**eligible for alerts**) when any catalog city matches exactly
(`warningAffectsCity`, `src/clients/inmet_client.js`):

- the city IBGE code is listed in `warning.geocodes` (comma-separated,
  whitespace-trimmed) **or** in the parenthetical codes of `warning.municipios`
  entries (`"Name - UF (1234567)"`), **or**
- `warning.municipios` contains an entry whose name equals the city name
  exactly (case- and accent-insensitive) and whose UF is `RS`.

Substring matching is forbidden: entries such as `"Lajeado Grande - SC"` or
`"São João do Triunfo - PR"` must never match `"Lajeado"` or `"Triunfo"` in RS
(false positives from live red alert `28224` on 2026-09-10, which listed
`Lajeado, Teutônia, Triunfo` while actually covering `Lajeado Grande - SC`,
`São João do Triunfo - PR` and `Tenente Portela - RS`).

Matching cities are attached as `affectedRegionalCities`. Warnings that match no
catalog city but mention `Rio Grande do Sul` / `RS` in `estados` are kept as
`stateWarnings` for informational listing only — they **never trigger alerts**.

---

## 4. Thresholds & Configuration

### 4.1 Independent Per-Institute Thresholds

INMET and Defesa Civil RS have **independent minimum severity thresholds**:

| Setting | SQLite key | Env fallback | Default |
| :--- | :--- | :--- | :--- |
| INMET minimum severity | `inmet_min_severity` | `INMET_MIN_SEVERITY` | `RED` |
| Defesa Civil RS minimum severity | `defesa_civil_min_severity` | `DEFESA_CIVIL_MIN_SEVERITY` | `ORANGE` |
| Regional radius (km) | `radius_km` | None (database-only) | `50` |
| Cycle interval (minutes) | `interval_minutes` | None (database-only) | `15` |

Defaults are seeded into SQLite by `migrations/002_seed_default_settings.sql`
using `INSERT OR IGNORE`, so operator-configured values survive re-deploys.

### 4.2 Precedence Chain

`parseMonitorConfig()` resolves each setting as:

1. **SQLite `system_settings`** — source of truth (read via `loadAllSettings`).
2. **Environment variables** — severity-tier thresholds only (`INMET_MIN_SEVERITY`, `DEFESA_CIVIL_MIN_SEVERITY`). Radius and interval no longer read the environment.
3. **Hard-coded safe defaults** (table above).

Safety clamps: interval is floored at **1 second**; radius must parse to a
positive integer.

### 4.3 Runtime Reconfiguration

Administrators change thresholds at runtime through the bot's inline menus
(`/config` → callback data `set_inmet:<TIER>`, `set_dc:<TIER>`,
`set_radius:<KM>`, `set_interval:<MIN>`). Updates flow through
`updateConfig()`, which persists to `system_settings` and reschedules the timer
immediately — no restart required.

### 4.4 Legacy Policy Presets

`evaluateHighRisksIn24hWindow` still accepts a legacy `alertPolicy` argument,
mapped onto the independent thresholds:

| Preset | INMET level | Defesa Civil level |
| :--- | :--- | :--- |
| `school` | `RED` | `ORANGE` |
| `red_only` | `RED` | `RED` |
| `all` | `YELLOW` | `YELLOW` |

Presets exist for backwards compatibility only; new code must use the explicit
per-institute parameters.

---

## 5. Detection Rules

All rules below are evaluated against a rolling window:
`windowStart = now`, `windowEnd = now + 24h`.

### 5.1 INMET Official Warnings (`INMET_OFFICIAL_WARNING`)

A warning produces an event when **all three** gates pass:

1. **Geographic gate** — at least one catalog city matched (§3.3).
2. **Time gate** — the warning interval overlaps the 24h window:
   `start <= windowEnd && end >= windowStart`. Timestamps are parsed by
   `parseWarningDate`, which accepts ISO-like (`YYYY-MM-DD HH:MM[:SS]`) and
   Brazilian (`DD/MM/YYYY HH:MM[:SS]`) formats; values **without an explicit
   offset are interpreted as America/Sao_Paulo (-03:00)**, because the process
   may run in a UTC container. Missing/unparseable bounds are treated as open
   (the existing bound alone decides overlap).
3. **Severity gate** — derived tier (§2.3) ≥ configured INMET threshold.

The emitted event preserves INMET's own description, severity label, risks, and
validity window verbatim.

### 5.2 Forecast Analysis (`FORECAST_ANALYSIS`)

For every municipality with a usable forecast, each date key (`DD/MM/YYYY`,
parsed as São Paulo midnight by `parseForecastDate`) is checked against the
window. Days with period breakdowns evaluate **only** `manha` (06–12h),
`tarde` (12–18h), and `noite` (18–24h); days without period breakdowns are
evaluated as one full-day block (00–24h). A period is analyzed when it overlaps
the 24h window.

`analyzeForecastRisks(periodData)` then applies these rules on lower-cased text
fields (`resumo`, `int_vento`) and numeric fields (`temp_min`, `temp_max`,
`umidade_min`):

| # | Condition (checked top-down; first match wins within the group) | Type | Grading |
| :--- | :--- | :--- | :--- |
| 1a | `resumo` contains `ciclone`, `temporal`, `tempestade`, or both `granizo` **and** `chuva` | Tempestade Severa / Temporal Extremo | HIGH |
| 1b | else `resumo` contains `chuva`, `pancadas`, `trovoadas`, or `chuvoso` | Chuva / Instabilidade | MODERATE |
| 2a | `resumo` contains `neve`/`chuva congelada`, or `temp_min <= 0°C` | Frio Extremo / Risco de Congelamento | HIGH |
| 2b | else `resumo` contains `geada`, or `temp_min <= 4°C` | Geada / Frio Típico de Inverno | MODERATE |
| 2c | else `temp_min <= 8°C` | Aviso de Baixa Temperatura | LOW |
| 3a | `temp_max >= 40°C` | Onda de Calor Extrema / Risco à Saúde | HIGH |
| 3b | else `temp_max >= 34°C` | Calor Intenso | MODERATE |
| 4a | `umidade_min <= 12%` | Emergência de Baixa Umidade do Ar | HIGH |
| 4b | else `umidade_min <= 25%` | Aviso de Baixa Umidade Relativa do Ar | MODERATE |
| 5a | `resumo` contains `ciclone`/`vendaval`, `int_vento` contains `muito forte`, or `forte` + `resumo` contains `vento` | Vendaval / Rajadas Destrutivas de Vento | HIGH |
| 5b | else `int_vento` contains `forte` or `rajadas` | Ventos Fortes / Rajadas de Vento | MODERATE |

Groups are independent: one period can emit up to five events (one per group).
Gradings pass the INMET threshold as follows: `HIGH` always passes when the
source is enabled; `MODERATE` requires threshold ≤ `ORANGE`; `LOW` requires
threshold ≤ `YELLOW`.

### 5.3 Defesa Civil RS Telemetry (`DEFESA_CIVIL_RS`)

Real-time station telemetry is **not** filtered by the time window (it *is* the
present). Default queried stations: `DCRS-00032` (Charqueadas),
`DCRS-00093` (General Câmara / São Jerônimo), `DCRS-00076` (Eldorado do Sul),
`DCRS-00054` (Barra do Ribeiro). Metadata for `DCRS-00033` / `DCRS-00122`
(Porto Alegre) exists in `REGIONAL_STATIONS` for name resolution.

Measurements read per station: rain accumulations `min005`, `h001`, `h003`,
`h024` (mm); wind gust `velocidade_maxima` (km/h); river `rio_nivel` (m) and
`rio_nivel_tendencia` (m/h). The API replaced the 15-minute bucket (`min015`)
with a 5-minute one (`min005`), so the Orange trigger normalizes it as
`rain_15min_equivalent = rain_5min * 3` to preserve the previous 20 mm/15min
rain rate (~84 mm/h) instead of making the rule 3x stricter. Rules per station:

| Group | RED (Alerta Máximo) 🔴 | ORANGE (Alerta) 🟠 |
| :--- | :--- | :--- |
| Rain accumulation | `rain_1h >= 50` **or** `rain_3h >= 80` | `rain_5min * 3 >= 20` **or** `rain_1h >= 30` **or** `rain_3h >= 50` **or** `rain_24h >= 80` |
| Wind gust | `gust >= 100 km/h` | `gust >= 75 km/h` |
| River level / trend | `level >= floodLevelM` **or** `trend >= 0.5 m/h` | `level > alertLevelM` **or** `trend >= 0.25 m/h` |

Notes:

- Rain and wind groups are mutually exclusive first-match (RED wins over
  ORANGE); the river group is evaluated independently of both.
- The **absolute river cota keeps the alert active even after the rise
  stabilizes** (trend ≈ 0 but level ≥ threshold still fires).
- Missing readings parse as `0` (river level missing ⇒ river group skipped).
- River absolute-level rules use the **per-station official quotas**
  (`alertLevelM` / `floodLevelM`) defined in `REGIONAL_STATIONS`
  (§5.3.1); stations without a registered quota fall back to trend-only
  detection.
- Events pass the Defesa Civil threshold gate from §4.1 (`colorTier` rank ≥
  configured rank).
- Reporting policy: telemetry values are relayed verbatim as published by the
  station, with **one exception** — readings that cannot be meteorological data
  at all are discarded instead of alerted, and registered once per station in
  `unknown_alert_sources` (`describeWindSensorFault`,
  `src/clients/defesa_civil_client.js`): a gust above
  `MAX_PLAUSIBLE_WIND_GUST_KMH` (300 km/h) or a bearing outside 0–360°. This
  rejects the saturated 16-bit register DCRS-00093 published from 2026-09-21 to
  2026-09-24 (655.35 km/h = 65535/100 with direction 6553.5°), which used to
  re-fire a RED "Vendaval" alert on every scan. Genuine extreme readings are
  still relayed without downscaling.
- Station-to-municipality mapping: a station label covering two municipalities
  (DCRS-00093 "General Camara / Sao Jeronimo") is split on "/" so
  `affectedCities` contains real municipality names and unique-city counts can
  never exceed the monitored catalog (39-de-38 bug, 2026-09-21).

#### 5.3.1 Official River Quotas & Threshold Provenance

River quotas are official values tied to each gauge's local reference, not
invented globals. A previous global pair (> 5.5 m alert / ≥ 6.5 m flood) was
removed after evidence showed it exceeded Charqueadas' real cota de inundação
(4.6 m) — it would have stayed silent during the July 2026 red-alert Jacuí
flood.

| Station (`alertLevelM` → `floodLevelM`) | Values (m) | Source |
| :--- | :--- | :--- |
| `DCRS-00032` Charqueadas | 4.05 → 4.6 | Cota de inundação 4,6 m per Defesa Civil RS bulletin reported by Correio do Povo / Rádio Guaíba (2026-07-23/24); 4.05 m is an upper bound for the cota de alerta (water had already surpassed it at that reading). No exact published alert value found in Defesa Civil RS bulletins, ANA HIDROWEB, ClimaRS or 2026 press as of 2026-08 |
| `DCRS-00093` General Câmara / São Jerônimo | 4.14 → 4.64 | Flood cota 4,64 m from ANA telemetry (nivelguaiba.com.br); alert value provisional (flood − 0.5 m), no published official figure found |
| Guaíba stations: `DCRS-00076`, `DCRS-00054`, `DCRS-00033`, `DCRS-00122` | 2.55 → 3.0 | Cais Mauá C6 reference gauge (ANA code `87450004`): inundação 3,00 m is the only formally registered ANA quota; the 2,55 m alerta is the Defesa Civil RS / Porto Alegre operational trigger (estado.rs.gov.br, 2024-05-28), commonly cited as 2,50 m in 2026 press (G1, Agora RS, SGB simulations) |

Caveats:

- SGB/ANA warn quotas are *local, arbitrary references* valid only for the
  specific gauge they were defined on; cross-check each station's live
  `rio_nivel` against its reference gauge before trusting absolute-level
  triggers (especially for the Lago Guaíba stations mapped to Cais Mauá C6).
- Independent monitors such as nivelguaiba.com.br calibrate only the *cota de
  inundação* per city and derive "alerta" status from trend — consistent with
  this project keeping trend-based rules alongside absolute quotas.
- Rain/wind thresholds intentionally align with INMET's published warning
  criteria (rain: Yellow 20–30 mm/h / ≤ 50 mm/day, Orange 30–60 mm/h /
  50–100 mm/day, Red > 60 mm/h / > 100 mm/day; wind: Yellow 40–60 km/h,
  Orange 61–99 km/h, Red > 100 km/h). Two deliberate deviations: our RED rain
  (≥ 50 mm/h) is stricter than INMET red to compensate for telemetry noise,
  and our ORANGE wind (75 km/h) sits inside INMET's orange band rather than at
  its lower edge (61 km/h) to reduce false positives from lake breeze gusts.

---

## 6. Normalized Event Schema

Every detection rule must emit this exact shape (fields consumed by the
dispatcher, aggregator, formatter, and persistence layer):

```js
{
  source: 'INMET_OFFICIAL_WARNING' | 'FORECAST_ANALYSIS' | 'DEFESA_CIVIL_RS',
  eventId: '<provider id or null>',   // stable provider identifier, preferred for identity
  type: '<human hazard name>',        // INMET: descricao || tipo
  alertType: '<original provider type or null>', // INMET `tipo` (e.g. 'Chuvas Intensas'); null for other sources
  category: '<chuva|temperatura|vento|umidade|rio>', // explicit producer classification (see below)
  severity: '<original label>',       // e.g. 'Grande Perigo', 'HIGH (Red Equivalent)', 'Alerta Máximo (Red)'
  colorTier: 'RED' | 'ORANGE' | 'YELLOW',
  emoji: '🔴' | '🟠' | '🟡' | '⚪',
  affectedCities: ['<municipality names>'],
  forecastDate: '<DD/MM/YYYY>',       // FORECAST_ANALYSIS only; omitted by other sources
  timeframe: '<display window>',
  details: '<measured/predicted evidence>',
  triggerReason: '<why the alert fired>'
}
```

The display alert type comes from `getAlertTypeLabel(event)`
(`src/monitoring/risk_analyzer.js`): the unified category (`getEventCategory` →
`ALERT_CATEGORIES`, e.g. `🌧️ Chuva e Alagamentos`), plus the raw
`alertType`/`tipo` suffix (`• <tipo>`) when it differs from `type`.
Category resolution is explicit-first: `getEventCategory(event)`
(`src/monitoring/risk_analyzer.js`) returns `event.category` verbatim when it
is a valid `ALERT_CATEGORIES` key. Producers attach it at creation —
`classifyInmetWarningCategory(warning)` maps INMET `descricao`/`tipo` only
(never free-text `riscos`/`details` boilerplate such as 'transporte
rodoviario' or 'ventos superiores a 100 km/h'), `analyzeForecastRisks`
labels each numeric finding (temperatura/umidade/vento), and
`evaluateDefesaCivilRisks` labels each telemetry group (chuva/vento/rio).
Free-text keyword matching (NFD diacritic-stripped, since JS `\b` is
ASCII-only) is a legacy fallback for events without `category` (old
snapshots, third-party shapes) and must never override an explicit value.

After aggregation (§7) events may also carry `aggregatedCount`.

---

## 7. Deduplication, Aggregation & Ordering

Two distinct mechanisms operate at different stages — do not conflate them.

### 7.1 Event Identity — `getRiskEventKey`

Event identity follows a three-branch rule so ongoing hazards keep a stable key
across periods and cycles without collapsing distinct dates, cities, or
severities:

1. **Provider ID (`INMET_OFFICIAL_WARNING`, `DEFESA_CIVIL_RS`):**
   `source|eventId`, where `eventId` is the provider identifier (e.g. INMET
   `id_aviso` or Defesa Civil station/group/tier key).
2. **Forecast analysis (`FORECAST_ANALYSIS` with `forecastDate`):**
   `FORECAST_ANALYSIS|<type>|<affectedCities.join('|')>|<forecastDate>|<colorTier>`.
   - Same city, **same date**, same severity across `manhã`/`tarde`/`noite` and
     subsequent cycles → **same key** (at most one alert per city/date/severity
     while the condition persists).
   - Same city, **different date** → distinct keys (each date alerts).
   - **Different city**, same date → distinct keys (new cities alert even when
     entering in a later cycle).
   - Same city/date, **different severity tier** (e.g. `ORANGE` → `RED`) →
     distinct keys, so a morning `MODERATE` event never swallows an afternoon
     `HIGH` escalation.
3. **Fallback (no `eventId` and no `forecastDate`):**
   `source|type|affectedCities.join('|')|timeframe`. Volatile readings (mm, °C,
   m) are always excluded from keys.

### 7.2 In-Cycle Deduplication

`evaluateHighRisksIn24hWindow` deduplicates events with identical keys inside a
single cycle. For `FORECAST_ANALYSIS` events sharing the same key across
multiple periods (`manhã`/`tarde`/`noite`) on the same date, the kept event
merges all observed periods chronologically without duplicates into
`Janela de 24h (DD/MM/AAAA, manhã, tarde, ...)` (preserving `forecastDate`) and
keeps the most severe numeric reading for `details`/`triggerReason` (falling
back to the first occurrence when readings are non-numeric, e.g. wind). Thus a
city with the same forecast hazard across multiple periods on the same date
emits one event per severity whose timeframe reflects every affected period. For
non-forecast sources, the first occurrence wins.

### 7.3 Cross-Cycle Suppression

`createAlertDispatcher` (§8) suppresses events whose key is already in the
active set. A complete cycle replaces that set; an incomplete cycle (§8.2) only
merges the events it actually delivered, so an outage cannot clear a live alert and
cannot turn the same alert into an hourly re-broadcast either (regression fixed
on 2026-11-04). The active key set is persisted in
`system_settings.active_alert_keys`, so a process or container restart does
**not** re-broadcast alerts that are still active (regression fixed on
2026-09-24: a restart re-sent an active RED vendaval alert to every
administrator). A condition that disappears on a complete cycle is cleared and
re-alerts if it returns.

### 7.4 Presentation Aggregation — `aggregateRiskEvents`

Before rendering, events are grouped by `source|type|colorTier` — plus
`forecastDate` for `FORECAST_ANALYSIS` events
(`FORECAST_ANALYSIS|type|colorTier|forecastDate`), so a batch spanning two
forecast dates produces one card per date without mixing dates:

- `affectedCities` are merged without duplicates and sorted with `pt-BR`
  collation;
- occurrence count becomes `aggregatedCount`;
- for `FORECAST_ANALYSIS`, period labels from single-city deduplication (§7.2)
  and across municipalities on the same date are preserved and merged
  chronologically into `Janela de 24h (DD/MM/AAAA, manhã, tarde, ...)`; for
  other sources, multiple distinct timeframes collapse to
  `Próximas 24h (N ocorrências)`;
- `triggerReason`/`details` are rewritten to describe the merged group
  (including the forecast date when present);
- groups are **sorted by severity rank descending** (RED first), breaking ties
  by `forecastDate` ascending.

Aggregation is presentation-only: metrics persist the raw event count.

---

## 8. Delivery Lifecycle & Statefulness

### 8.1 Dispatcher Semantics

`createAlertDispatcher(alertCallback, customDriver?)` enforces **at-least-once,
new-events-only** delivery:

1. Compute the key set of the current batch; select events whose keys are not in
   the previously active set (deduplicating within the batch).
2. Deliver only those new events via the callback.
3. If delivery reported no failures (`delivery.failed.length === 0`):
   - on a **complete** cycle, replace the active set with the current batch, so
     events that ended are cleared and may alert again if they return;
   - on an **incomplete** cycle, never replace the set (missing events may
     simply be unobserved) and merge the keys actually delivered into it.
4. Persist the resulting set to `system_settings.active_alert_keys` and write
   every delivered event to `alert_logs` via `logAlert` (one row per dispatched
   alert — a scan that only re-detects an active event writes nothing).

Consequences (intentional, keep them):

- A transient source outage cannot "clear" an active alert: incomplete cycles
  never replace the active set.
- A persistent source outage cannot re-broadcast an alert every cycle:
  delivered keys are merged into the persisted set even when the cycle is
  incomplete (2026-11-04 regression: a permanent Defesa Civil 400 kept
  `dataComplete=false`, so the same INMET warning was re-sent 29 times).
- Partial Telegram failure means the whole batch is retried next cycle —
  surviving admins may receive duplicates. At-least-once beats silently
  dropped alerts.
- An event that persists across cycles is delivered once, not every cycle,
  **including across process restarts** (the key set is persisted, not
  in-memory only).
- `alert_logs` audits deliveries: 43 identical rows/day regression of
  2026-09-24 came from logging detections at every scan instead.

### 8.2 Data Quality Gating

`performRegionalRiskMonitoring` fetches the three sources under
`Promise.allSettled` and records a `dataQuality` report (`complete`, per-source
availability, forecast failure count, error strings). Rules:

- An incomplete cycle can still raise alerts from whichever sources succeeded.
- An incomplete cycle **must not** emit an "all clear" conclusion.
- **Any** missing or unusable forecast makes the cycle incomplete: no tolerance,
  no percentage threshold. One city without a forecast is enough to suppress the
  "all clear" conclusion and to notify the developer, because the region is not
  fully observed. Transient gaps are prevented at the source instead — the fetch
  retries before the cycle counts a failure (below).
- The operator error names the offenders, not only the count:
  `INMET forecasts failed or were empty for 1 of 38 municipalities (coverage 97.4%): Butiá (fetch failed)`.
  Up to five are listed, with `e mais N` beyond that; cities that returned no
  row at all appear as `(sem resposta)`.
- Forecast HTTP fetches retry transient failures before the cycle counts them:
  `INMET_FETCH_RETRIES` extra attempts (default `1`) spaced by
  `INMET_FETCH_RETRY_DELAY_MS` × attempt (default `600`), with each attempt
  capped by `INMET_FETCH_TIMEOUT_MS` (default `15000`) — a stalled socket must
  fail so the retry can run. Only transport errors and `429`/`5xx` retry: a
  `4xx`, and a `200` whose body is not valid JSON, are deterministic and fail
  immediately. One `fetch_logs` row is written per call, carrying the final
  outcome, the HTTP status (even when the body failed to parse), and the total
  duration.
- Every numeric env knob is parsed by `readBoundedNumber`
  (`src/helpers/env_number.js`): a blank line, a `95%` typo, or an out-of-range
  value falls back to the default instead of becoming `0`/`NaN`.
- Cycle outcome and errors are persisted via `logMonitorCycle`; each
  **delivered** event is persisted via `logAlert` (§8.1 step 4).
- Cycle and fetch durations are clamped to `MAX_DURATION_MS` (10 min) by
  `clampDurationMs` (`src/model/log_database.js`): a system clock jump during a
  request produced rows of 5,098,355,648 ms on 2026-09-24 and dragged the
  average latency shown by `/status` to 1,413,117 ms.

### 8.3 Delivery Target

Alerts go **only** to allowlisted administrator chats (`sendToAdmins` in
`src/bot/telegram.js`), chunked by `splitTelegramMessage` to stay under Telegram's
4096-character limit, and attach the action-tray inline keyboard
(🚨 Alertas Ativos / 🔔 Disparos / 🏠 Painel). Delivery result shape:
`{ sent: [{chatId, chunks}], failed: [{chatId, error}] }`.

### 8.4 Admin-Triggered E-mail & Combined Dispatch

From **🔔 Disparos** (reached from any alert surface) the administrator gets
exactly three actions: **✏️ Compor mensagem**, **⚙️ Ver configurações**, and
**🚀 Enviar disparo**. The flow is driven by the **last scan snapshot**
(never re-fetches sources):

1. `renderMessageCompose` shows the hazard summary, impacted zone, the
   recipients (`ALERT_EMAIL_TO` — one address or several separated by commas;
   malformed entries are dropped and a placeholder is used when none remain
   valid) and the current
   institution message — the default (`DEFAULT_EMAIL_CUSTOM_MESSAGE`) on
   first use, the last saved value afterwards
   (`system_settings.email_custom_message`). The **same** message is quoted by
   the e-mail *and* is the SMS body in full (§8.5), so there is **one compose
   screen, not one per channel**; it is reachable both from the alert's
   **🔔 Disparos** menu and from **⚙️ Configurações → 🔔 Disparos**.
2. The admin edits it via bot text (`action:message_edit` → the next admin
   message is saved by `saveEmailCustomMessage` and becomes the new default
   **for both means** at once).
3. `action:dispatch_send` fires **every armed mean in a single action**:
   `sendAlertEmail` renders MJML (`renderAlertEmail`) and delivers through
   `EmailService` (Ethereal preview URL in dev, SMTP in production), then
   `sendAlertSms` (§8.5) runs when SMS is armed, then `sendAlertToGroup`
   posts the **public** alert card to the registered Telegram group when that
   mean is armed (§8.7). A disarmed mean is skipped and reported as such; with
   no mean able to receive the dispatch it is refused with a toast instead of
   editing the message. `renderDispatchResult` is the one receipt and embeds
   all per-mean receipts.
4. The dispatch **configuration** itself lives outside the alert: **⚙️
   Configurações → 🔔 Disparos** renders `renderDispatchConfig` +
   `buildDispatchConfigKeyboard`, whose switches persist as
   `system_settings.dispatch_email` / `.dispatch_sms` / `.dispatch_group`
   (`1` armed / `0` disarmed, armed when the row is absent). The **automatic**
   Telegram batch has **no switch** — see §8.3 — while the group is a switch,
   because it is an optional destination. The group target itself lives in
   `system_settings.telegram_group_id` / `.telegram_group_title`, written by
   the bot on `my_chat_member` (§8.7).

### 8.5 Admin-Triggered SMS Dispatch

A second admin-triggered channel mirrors §8.4 but targets the **subscriber
list** rather than the configured `ALERT_EMAIL_TO` recipient list. It is deliberately *not*
part of `createAlertCallback`: SMS never enters the at-least-once batch, so SMS
failures cannot re-trigger Telegram delivery (§8.1 consequence preserved).

1. Recipients live in `sms_subscribers` (migration `008`), managed by
   administrators only — `addSmsSubscriber` normalizes every accepted Brazilian
   spelling to E.164 (`55 + DDD + digits`), which makes `phone` the
   idempotency key; `removeSmsSubscriber` deletes by any spelling of the number.
2. `renderMessageCompose` (triggered by `action:message_compose`, reachable
   from the alert's **🔔 Disparos** menu *and* from **⚙️ Configurações →
   🔔 Disparos**) previews the hazard list, the **exact body, recipient count,
   segment count, and estimated credits** before the admin commits — every tap
   spends real balance.
3. `sendAlertSms` runs inside `action:dispatch_send`, whenever the SMS mean is
   armed: it resolves the institution message (stored value, else
   `DEFAULT_EMAIL_CUSTOM_MESSAGE`), rebuilds the body from the last scan
   snapshot (never re-fetches sources) and dispatches to all numbers in
   **one** `POST /v1/send` JSON array. Failures are contained as
   `{ ok: false, error }` and partial delivery is reported
   (`accepted` / `failed` / `credits`); the combined receipt comes from
   `renderDispatchResult`.
4. The body comes from `renderAlertSms` (`src/bot/sms_templates.js`): the
   **institution message alone**, flattened to a single line. There is no
   hazard summary, zone or timestamp — the e-mail comunicado carries those —
   and **no truncation**: a longer message simply costs more segments, which
   `renderMessageCompose` prices before the admin commits. Plain text only, **no
   emoji** (emoji force UCS-2 → 70 chars/segment instead of 160), so the
   shared default institution message stays at **1 credit**.
5. Credentials come from `getSmsConfig`: `SMSDEV_KEY` (≤128 chars, required in
   production), `SMSDEV_BASE_URL` (https only, defaults to
   `https://api.smsdev.com.br/v1`), and `SMS_TESTING=true` which skips the
   network entirely — rejected when `NODE_ENV=production`, exactly like
   `EMAIL_TESTING`. **Test mode never fakes a delivery:** `action:dispatch_send`
   hands the verbatim body to the administrator who pulled the trigger as a
   separate Telegram message bannered
   `🧪 MENSAGEM DE TESTE — NENHUM SMS FOI ENVIADO` (built by
   `buildSmsTestingNotice`), while the receipt itself reads
   `MODO TESTE — NENHUM SMS ENVIADO`.
6. **No delivery receipts.** DLR polling (`/v1/dlr`) and callbacks are
   intentionally out of scope; the gateway's `MENSAGEM NA FILA` acknowledgement
   is the terminal state. Consequence: a number that cannot receive SMS is
   discovered only through the `failed` count on the next attempt.

---

### 8.6 Citizen Self-Service Subscription (Consent Capture)

The list from §8.5 can also be filled by citizens authorizing **their own**
number. Capture is a two-step consent, never a free-typed field:

1. **Entry:** `/start inscrever` (shareable deep link
   `https://t.me/<bot>?start=inscrever`) or the `/inscrever` command. The
   keyword is matched **before** invite-code extraction — `extractInviteCodeFromText`
   would otherwise read `INSCREVE` as an 8-character invite code.
2. **Step 1 — term:** `buildConsentRequestMessage()` renders the official LGPD
   term (finalidade, dados coletados, guarda, revogação, controlador) with the
   `[✅ Concordo]` / `[❌ Recusar]` callbacks (`consent:agree`,
   `consent:decline`). Both are routed **before** the administrator gate:
   subscribing never grants, and never requires, admin rights.
3. **Step 2 — capture:** only after `consent:agree` does the bot send Telegram's
   native `request_contact` reply keyboard (`buildConsentContactKeyboard`).
   Because that button type does not exist on inline keyboards, the tap is
   itself the recorded act that delivers `message:contact`.
4. **Invariants:** a row is written only while an agreement from the *same*
   chat is pending (`_consentContactPending`) and the card belongs to the sender
   (`contact.user_id`); third-party cards, foreign or malformed numbers, and
   unsolicited contacts store nothing; an invalid number keeps the consent
   pending so a valid one can follow; the receipt masks the number
   (`+55 43 •••••-8888`) and every stored row goes through
   `addSmsSubscriber` — there is **no second store**.
5. **Revocation:** `/revogar` → `removeSmsSubscribersByChatId` deletes exactly the
   rows that chat registered (numbers owned by other chats are untouched), and
   the `❌ Cancelar` button aborts between agreement and share. Both paths, like
   a refusal, confirm with `NENHUM DADO FOI ARMAZENADO` when nothing was kept.

---

### 8.7 Admin-Triggered Telegram Group Dispatch

The institution's own Telegram group is a third configurable mean, alongside
e-mail (§8.4) and SMS (§8.5). It is **manual only**: it never joins the
automatic batch of §8.3, which stays administrator-only.

1. **Discovery, never configuration.** On `my_chat_member` (a filter
   registered in `registerHandlers`) the bot persists
   `system_settings.telegram_group_id` / `.telegram_group_title` when it is
   added to a `group`/`supergroup`, and clears both when it is removed —
   private chats are ignored, so an administrator never types a chat ID. The
   bot confirms inside the group, which doubles as a send-rights check.
2. **Arm and fire.** `dispatch_group` (`1` armed / `0` disarmed, **armed when
   the row is absent**) is the switch in **⚙️ Configurações → 🔔 Disparos**.
   `action:dispatch_send` reaches the group only when that switch is on **and**
   a target exists, then reports it in the `👥 GRUPO NO TELEGRAM` section of
   `renderDispatchResult` — `Enviado…`, `Nenhum grupo conectado…` or
   `Canal DESATIVADO…`.
3. **Public payload.** `sendAlertToGroup` posts `formatHighRiskAlert` plus the
   quoted institution message with `buildGroupAlertKeyboard`: a single
   `https://t.me/<bot>?start=inscrever` URL button (the §8.6 deep link). The
   administrator tray is **never** attached — the callback router rejects
   non-admins, so it would only advertise dead controls, and the deep link
   keeps contact sharing in a **private** chat where the rest of the group
   cannot see the number.
4. **Containment.** Delivery goes through `TelegramBotClient.sendMessage`,
   which chunks at 4096 characters and returns `{ error }` instead of throwing,
   so an unreachable group degrades to one failed receipt line while e-mail and
   SMS still complete (§10).

### 8.8 Developer Operational Notifications

Operational failures are reported **out of band** to a single developer chat
(`DEV_TELEGRAM_CHAT_ID`) as a plain Telegram DM. This channel is deliberately
separate from the administrator alert path: it does not use the admin
allowlist, the alert keyboard, or `alert_logs`, and it never blocks a
monitoring cycle.

Reported conditions:

- an incomplete data cycle (`monitor-data-quality`) — lists the source errors;
- an unexpected cycle failure (`monitor-cycle`);
- a failed administrator alert delivery (`telegram-alert-delivery`);
- a failed Telegram update handler (`telegram-update`);
- a stopped polling loop (`telegram-polling`);
- an unhandled promise rejection (`process-unhandled-rejection`).

`createDevNotifier` (`src/helpers/dev_notifier.js`) rate-limits identical keys
for `DEV_NOTIFY_COOLDOWN_MINUTES` (default **360**), so a persistent upstream
outage produces a reminder every six hours instead of one message per cycle.
Failed transport attempts are not recorded, so the next occurrence retries.
The notifier never throws: a broken developer channel cannot break the bot.

---

## 9. Message Formatting & Presentation

`WeatherTelegramBot.formatHighRiskAlert(events, sentAt)` renders broadcasts:

1. Aggregate events (§7.4).
2. Choose copy from `getAlertPresentation` based on the **highest tier in the
   batch**:

| Highest tier | Header | Criteria line | Footer |
| :--- | :--- | :--- | :--- |
| RED | `🚨 ALERTA METEOROLÓGICO SEVERO` | `🏫 CRITÉRIO: AVALIAÇÃO DE SUSPENSÃO DE AULAS / ATIVIDADES` | contingency-plan recommendation for school transport |
| ORANGE | `⚠️ ALERTA METEOROLÓGICO — RISCO SEVERO` | `🚧 CRITÉRIO: AVALIAÇÃO DE SEGURANÇA E CONTINGÊNCIA` | assess transport, follow official guidance |
| YELLOW | `ℹ️ AVISO METEOROLÓGICO — RISCO POTENCIAL` | `👁️ CRITÉRIO: ACOMPANHAMENTO E PREPARAÇÃO` | keep monitoring official updates |
| OFF | `ℹ️ AVISO METEOROLÓGICO` | `👁️ CRITÉRIO: ACOMPANHAMENTO` | consult official updates |

3. Body layout per aggregated event (fields separated by `CARD_DIVIDER`):
   numbered line with `emoji` + `type` (+ grouped-occurrence note), then
   indented `Tipo:` alert type (`getAlertTypeLabel` — category + INMET `tipo`
   when different), `Severidade:` badge, `Origem:` source, `Municípios Impactados:`,
   `Janela:`, `💡 Motivo do Disparo:`, and `📝 Detalhes:` (omitted when equal
   to the reason).
4. Header block includes the São Paulo-timezone timestamp (`pt-BR` format) and
   the aggregated-vs-raw counts.

The `/alertas` on-demand report (`renderActiveAlertsReport`) reuses the same
aggregation, presentation selection, and badge logic, and additionally shows
the applied thresholds, radius, municipality coverage, and any data-quality
warnings. All timestamps shown to users are `America/Sao_Paulo`.

The email comunicado (`renderAlertEmail` in `src/bot/email_templates.js`) carries
the same aggregated hazards with an email badge per tier (RED `#C62828`,
ORANGE `#EF6C00`, YELLOW `#F9A825`, UNKNOWN `#6A1B9A`), the entity summary
(`Resumo da entidade:` via `getAlertTypeLabel` — unified category plus the
provider's original type), the impacted-zone line, timeframes, trigger reasons,
and the institution message in a quoted box (omitted when skipped). Technical
`Origem` source codes are never shown in the email. Subject contract:
`🚨 <top hazard type> — Charqueadas/RS (<N> alerta(s))`. The MJML must compile
strictly with zero errors and no `{{placeholder}}` leaks; the plain-text part
mirrors the HTML content.

---

## 10. Error Containment Guarantees

Required behavior for the 24/7 process (enforced by tests and review):

- Source fetches are isolated: one failing source degrades `dataQuality`, never
  aborts the cycle (`Promise.allSettled`); per-city forecast failures are
  contained to that city (`forecast: {}, error`).
- A crashing cycle is caught by the loop; the service logs and continues
  ("o serviço continuará ativo"). The `isRunning` guard prevents overlapping
  cycles.
- HTTP clients log failures to SQLite (`logFetch`) and return empty structures
  instead of throwing into the loop (Defesa Civil client throws only when
  `throwOnError: true`, which the coordinator uses to convert transport errors
  into data-quality degradation).
- Telegram delivery failures are caught per chat and surfaced through
  `delivery.failed`; they never terminate the process.
- Email comunicado failures (missing SMTP config, transport errors, empty
  snapshot) are contained inside `sendAlertEmail` as `{ ok: false, error }`
  and reported in-chat; the bot loop and monitor cycles are unaffected.

---

## 11. Implementation Map

| Pipeline concern | Owning module | Key exports | Locking tests |
| :--- | :--- | :--- | :--- |
| INMET fetching, city catalog, warning matching, emoji | `src/clients/inmet_client.js` | `getSurroundingCities`, `getRegionalRiskWarnings`, `getRegionalForecasts`, `getAlertEmoji`, `extractWarningGeocodeSet`, `warningAffectsCity` | `tests/clients/inmet_client.test.js` |
| Defesa Civil GraphQL fetching + telemetry thresholds | `src/clients/defesa_civil_client.js` | `getDefesaCivilTelemetry`, `evaluateDefesaCivilRisks`, `REGIONAL_STATIONS` | covered via monitor/analyzer suites |
| Tier model, normalization, 24h evaluation, identity, aggregation | `src/monitoring/risk_analyzer.js` | `SEVERITY_LEVELS`, `normalizeSeverityTier`, `evaluateHighRisksIn24hWindow`, `analyzeForecastRisks`, `parseWarningDate`, `parseForecastDate`, `getRiskEventKey`, `aggregateRiskEvents`, `getEventCategory`, `classifyInmetWarningCategory`, `getAlertTypeLabel` | `tests/monitoring/monitor_service.test.js` |
| Config precedence, cycle orchestration, dispatcher, scheduling | `src/monitoring/monitor_service.js` | `parseMonitorConfig`, `performRegionalRiskMonitoring`, `createAlertDispatcher`, `startMonitoringService` | `tests/monitoring/monitor_service.test.js` |
| Thresholds menus, badges, presentation copy, message layout, dispatch screens | `src/bot/presentation.js` + `src/bot/keyboards.js` + `src/bot/telegram_bot.js` (orchestrator) | `INMET_SEVERITY_OPTIONS`, `DEFESA_CIVIL_SEVERITY_OPTIONS`, `CATEGORY_SEVERITY_OPTIONS`, `renderSeverityBadge`, `build*Keyboard`, `formatHighRiskAlert`, `renderActiveAlertsReport`, `renderLastScanReport`, `sendAlertEmail` | `tests/bot/telegram.test.js`, `tests/bot/email_action.test.js`, `tests/bot/dispatches.test.js` |
| Admin delivery + chunking | `src/bot/telegram.js` | `splitTelegramMessage`, `sendToAdmins` | `tests/bot/telegram.test.js` |
| Alert email transport (Ethereal dev, SMTP prod) | `src/helpers/email_client.js` | `getEmailConfig`, `getAlertEmailRecipients`, `EmailService`, `getEmailService` | `tests/helpers/email_client.test.js` |
| Alert email MJML template + custom-message store | `src/bot/email_templates.js` | `renderAlertEmail`, `getEmailCustomMessage`, `saveEmailCustomMessage`, `getEmailTierBadge` | `tests/bot/email_templates.test.js` |
| SMS gateway transport (env contract, E.164, credit math) | `src/helpers/sms_client.js` | `getSmsConfig`, `normalizeSmsNumber`, `countSmsSegments`, `SmsService`, `getSmsService` | `tests/helpers/sms_client.test.js` |
| SMS subscriber list (admin + citizen consent recipients) | `src/model/sms_subscriber_store.js` | `addSmsSubscriber`, `removeSmsSubscriber`, `removeSmsSubscribersByChatId`, `listSmsSubscribers`, `countSmsSubscribers`, `getSmsNumbers` | `tests/model/sms_subscriber_store.test.js` |
| Citizen consent term, contact capture, `/inscrever` + `/revogar` | `src/bot/presentation.js` + `src/bot/keyboards.js` + `src/bot/telegram_bot.js` | `buildConsentRequestMessage`, `buildConsentKeyboard`, `buildConsentContactKeyboard`, `buildRegularKeyboard`, `startSubscriptionConsent`, `removeSmsSubscribersByChatId` | `tests/bot/consent_flow.test.js` |
| Institution-message SMS body (single line, segment pricing) | `src/bot/sms_templates.js` | `renderAlertSms` | `tests/bot/sms_templates.test.js` |
| Alert dispatch menu, dispatch configuration, shared composer and combined dispatch | `src/bot/telegram_bot.js` + `src/bot/keyboards.js` + `src/bot/telegram.js` | `renderAlertDispatch`, `renderDispatchConfig`, `renderMessageCompose`, `renderDispatchResult`, `getDispatches`, `isDispatchEnabled`, `setDispatchEnabled`, `getTelegramGroup`, `setTelegramGroup`, `clearTelegramGroup`, `sendAlertToGroup`, `buildAlertDispatchKeyboard`, `buildDispatchConfigKeyboard`, `buildMessageComposeKeyboard`, `buildGroupAlertKeyboard`, `buildAlertActionKeyboard`, `buildActiveAlertsKeyboard`, `createAlertCallback`, `onMyChatMember`, `getBotUsername`, `sendMessage` | `tests/bot/dispatches.test.js` |
| SMS dispatch & subscriber screens | `src/bot/telegram_bot.js` + `src/bot/keyboards.js` + `src/bot/presentation.js` | `sendAlertSms`, `renderSmsResult`, `renderSmsSubscribers`, `buildSmsSubscribersKeyboard`, `buildSmsTestingNotice` | `tests/bot/sms_action.test.js` |
| Persistence of cycles/alerts/settings/fetches + retention | `src/model/log_database.js` | `logMonitorCycle`, `logAlert`, `saveSystemSetting`, `loadAllSettings`, `logFetch`, `getLogRetentionHours`, `cleanupOldLogs` | `tests/model/log_database.test.js` |
| Admin allowlist & invites (5-min, hash) | `src/model/admin_store.js` | `generateInviteCode`, `createAdminInviteCode`, `consumeInviteCode`, `getPersistedAdminChatIds`, `hashInviteCode` | `tests/model/admin_store.test.js` |
| DB driver | `src/helpers/database_driver.js` | `Sqlite` `withTransaction`, `insert`, `find`, `delete` | `tests/helpers/database_driver.test.js` |
| Seeded defaults | `migrations/002_seed_default_settings.sql` | — | `tests/helpers/migrate.test.js` |

---

## 12. Rules for Future Code

These requirements keep the methodology coherent. Reviewers must reject changes
that violate them.

1. **Single funnel.** All automatic alerts must flow through
   `evaluateHighRisksIn24hWindow` and the dispatcher. Never send Telegram
   alerts directly from a fetch client or analyzer.
2. **New sources.** A new data source must (a) normalize to the §6 event
   schema, including a truthful `colorTier`; (b) get its own independent
   threshold following §4 (SQLite key + migration seed + env fallback +
   `normalizeSeverityTier`-compatible values + bot menu option); (c) plug into
   `performRegionalRiskMonitoring` under the `Promise.allSettled` fan-out with
   its own `dataQuality` flag; and (d) be added to §11 and the tables in §2/§5.
3. **Threshold honesty.** Every emitted event must be gated by its source's
   configured threshold. If a source cannot produce a tier (e.g. no YELLOW
   telemetry events today), document that asymmetry here rather than inventing
   synthetic events.
4. **Color/tier changes are cross-cutting.** Changing tier derivation, emoji, or
   badge wording requires updating §2 tables, the deriving functions
   (`getAlertEmoji`, `renderSeverityBadge`, `getEventAlertTier`), and the
   locking tests in the same commit.
5. **Stable identities.** New event types must provide a durable `eventId` when
   the provider has one; fallback identities must exclude volatile measurements
   so ongoing hazards are not re-alerted every cycle.
6. **At-least-once delivery.** Never clear the dispatcher's active set on
   incomplete data or failed delivery, and never emit an all-clear from a
   degraded cycle (§8).
7. **Timezone discipline.** Naive local timestamps from Brazilian APIs are
   America/Sao_Paulo; user-facing timestamps are rendered in
   `America/Sao_Paulo` with `pt-BR` formatting. Parse only through
   `parseWarningDate` / `parseForecastDate`.
8. **Retention.** Log tables (`fetch_logs`, `alert_logs`, `monitor_cycle_logs`, `unknown_alert_sources`) and expired `admin_invites` are purged every scan via `cleanupOldLogs()` `src/model/log_database.js:569` using `LOG_RETENTION_HOURS` env (default `168h`, `0`=keep forever) with indexed `timestamp < cutoff` deletes `src/monitoring/monitor_service.js:415`.
9. **Documentation parity.** Any PR that changes filtering, thresholds, colors,
   wording, or delivery semantics updates this file in the same commit and adds
   or amends deterministic unit tests (mocked `fetch`, fake bot objects — no
   live network).
