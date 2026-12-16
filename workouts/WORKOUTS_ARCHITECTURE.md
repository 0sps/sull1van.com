# Sean's Log Workouts Architecture

The workout site runs in the browser from static HTML, CSS, JavaScript and JSON. Firebase Auth handles sign-in. Firestore stores the shared exercise catalog, completed workouts and user configuration. The browser stores unfinished workouts locally.

## High-Level System

```mermaid
flowchart LR
    User["User in browser / installed PWA"]

    subgraph Static["Static files under /workouts"]
        Login["index.html<br/>Google login + redirect gate"]
        App["app.html<br/>js/workout-app.js"]
        Progression["progression.html<br/>progression dashboard"]
        Body["body.html<br/>body metrics + PFRA scoring"]
        Data["data.html<br/>workout log explorer/editor/export"]
        Editor["training-plan-editor.html<br/>training plan editor"]
        Coach["js/coach.js<br/>progression recommendation engine"]
        Catalog["js/config.js<br/>shared catalog loader"]
        Seeds["training-plan.json<br/>progression-plan.json"]
        PWA["manifest.json<br/>service-worker.js<br/>icons/images"]
    end

    subgraph Browser["Browser runtime"]
        SW["Service Worker<br/>cache seans-log-v42-catalog-REVISION"]
        LS["localStorage<br/>catalog + config cache + workout drafts"]
        Charts["Chart.js<br/>body metrics charts"]
    end

    subgraph Firebase["Firebase project workout-c7be0"]
        Auth["Firebase Auth<br/>Google sign-in"]
        Firestore["Cloud Firestore"]
        Rules["firestore.rules"]
    end

    subgraph BodyFirebase["Firebase project bodydata-7a30d"]
        BodyStore["Cloud Firestore<br/>bodyMeasurements"]
        BodyRules["body-firestore.rules"]
    end

    Source["workouts/exercises.json"] --> Publish["Netlify production build<br/>_scripts/publish-exercises.mjs"]
    Publish -->|atomic commit| Shared["exercises/metadata + exercises/catalog"]
    Publish -->|stamp revision| Fallback["Deployed exercises.json"]
    Fallback -->|precache| SW
    SW -->|offline fallback| Catalog
    App --> Catalog
    Progression --> Catalog
    Data --> Catalog
    Editor --> Catalog
    Catalog <--> LS
    Catalog -->|read| Shared
    Rules -. enforce client access .-> Shared
    User --> Login
    Login --> Auth
    Auth --> App
    App --> Coach
    App --> Seeds
    Progression --> Seeds
    Editor --> Seeds
    LocalDB["IndexedDB per account<br/>pending workouts and season snapshot"]
    App <--> LocalDB
    Progression <--> LocalDB
    Body -->|One-time comparison in session storage| Progression
    App <--> LS
    Progression <--> LS
    Data <--> LS
    Editor <--> LS
    Body --> Charts
    PWA --> SW
    App <--> Firestore
    Progression <--> Firestore
    Data <--> Firestore
    Editor <--> Firestore
    Body <--> BodyStore
    BodyRules -. enforce .-> BodyStore
    Rules -. enforce .-> Firestore
```

## Page Responsibilities

| File | Role | Main data touched |
| --- | --- | --- |
| `index.html` | Login screen and redirect gate. Uses Google sign-in and only redirects to approved local pages. | Firebase Auth only |
| `app.html` | Logger markup, Firebase sign-in and service worker registration. The entry module is `js/workout-app.js`. | `exercises/metadata`, `exercises/catalog`, `users/{email}`, `users/{email}/workouts`, `users/{email}/config/*`, `workoutProgress_{email}` |
| `progression.html` | Season records and goals, strength, muscle volume, consistency and season comparisons. Additional history loads on demand for longer periods. | `exercises/metadata`, `exercises/catalog`, `users/{email}/workouts`, `trainingPlan`, `progressionPlan`, `activeSeason`, local config cache |
| `data.html` | Data explorer/editor/export tool for workout logs. Can edit/delete logs and validate against exercise config. | `exercises/metadata`, `exercises/catalog`, `users/{email}/workouts` |
| `training-plan-editor.html` | UI for editing the user's training plan config. Saves only `trainingPlan`; does not touch workout logs or in-progress workout state. | `exercises/metadata`, `exercises/catalog`, `users/{email}/config/trainingPlan`, local config cache |
| `body.html` | Body measurements dashboard, Chart.js visualization, and USAF/PFRA-style scoring tools. | Top-level `bodyMeasurements` collection filtered by `userId` |
| `service-worker.js` | Network-first for pages, scripts, styles, plans and the manifest. Precache the offline exercise library and icon. | Cache Storage `seans-log-v42-catalog-REVISION` |
| `js/strength.js` | Shared formula classifier and estimated 1RM calculator. Treats `NONE` as rep-only, uses Epley for blank formulas, and uses the actual rep count in estimate calculations. | Exercise metadata and working sets supplied by page callers; no direct Firestore calls |
| `js/config-loader.js` | Shared plan transactions, per-user cache and bundled seed loading for the logger, dashboard and editor. Editor access requires server confirmation for writes. | User configs and bundled JSON; page-owned cache helpers |
| `css/base.css` | Shared identical declarations for the logger, progression dashboard, and training-plan editor. Page scopes use zero specificity, and local styles retain their overrides. | No user data |
| `js/records.js` | Shared active-season PR evaluator and timeline. Uses estimated 1RM for formula-eligible exercises and max reps for `NONE` exercises. | Exercise metadata, active season start date, and in-memory season logs supplied by page callers; no direct Firestore calls |
| `js/coach.js` | Shared working-set recommendation engine and season chart snippets. Uses complete attempts to recommend repeat, increase, or a lighter step. See `COACH.md` for the decision rules. | Active-season history and plan inputs supplied by `app.html` and `progression.html`; no direct Firestore calls |
| `css/coach.css` | Shared coach presentation for the logger and progression dashboard: prescriptions, disclosures, status, dialog focus, and responsive layout. | No user data |

## Logger modules

Start in `js/workout-app.js` for UI events. To trace a save, follow `completeWorkout` into `buildWorkoutPayload` in `workout-logic.js`, then `saveWorkoutData` through the pending queue in `offline.js` to `commitWorkout` in `workout-storage.js`.

| Module | Responsibility |
| --- | --- |
| `workout-app.js` | Manage page state, event handlers, screen updates and file downloads. |
| `workout-logic.js` | Validate entries, calculate totals, prepare submitted sets and format HTML, PR charts and CSV. |
| `session-view.js` | Coordinate focus, rest, wake lock, undo and lift controls. |
| `workout-session.js` | Derive the displayed workout, session time, substitution ranking, plan changes and recaps. |
| `offline.js` | Queue new workouts, retry uploads, handle conflicts and export JSON. |
| `workout-storage.js` | Manage account-specific IndexedDB snapshots, local drafts and revision-checked workout saves, ID moves and deletes shared with Data Explorer. |

The logger and progression dashboard use `js/workout-history.js` to query the active season once, newest first. The logger derives Recent from the first five entries. Edits and deletes replace the in-memory list, which invalidates cached recommendations. Changing the season reloads the complete date range. Data Explorer compares the version opened in its editor with the current document when the undo countdown finishes. A conflicting delete restores the latest server snapshot.

The four workout pages use `js/workout-firebase.js` to start the authenticated session and use the same document paths. The login page loads only the shared `js/workout-auth.js` and the Auth SDK. The profile update uses Firebase's last sign-in time and remembers successful writes across page loads in local storage. Body retains a separate Firebase project.

## Firestore collections

```mermaid
erDiagram
    USERS ||--o{ USER_WORKOUTS : owns
    USERS ||--o{ USER_CONFIG : owns
    AUTH_USER ||--o{ BODY_MEASUREMENTS : writes

    USERS {
        string email
        string displayName
        string photoURL
        string lastLoginAt
    }

    USER_WORKOUTS {
        string id
        string date
        string workoutName
        int revision
        array exercises
        string seasonId
        string sessionId
        string startedAt
        int durationSeconds
        array plannedExercises
        string notes
        int effort
        string updatedAt
    }

    USER_CONFIG {
        string configId "trainingPlan | progressionPlan | activeSeason"
        object payload
        string lastUpdatedDate
        string lastGeneratedAt
    }

    BODY_MEASUREMENTS {
        number id
        string date
        string userId
        number weight
        number height
        number waist
        number chest
        number bodyFat
        string updatedAt
    }

    EXERCISE_METADATA ||--|| EXERCISE_CATALOG : versions
    EXERCISE_METADATA {
        int schemaVersion
        int revision
        string hash
        int exerciseCount
        timestamp updatedAt
        string sourceCommit
    }
    EXERCISE_CATALOG {
        int schemaVersion
        int revision
        map exercises
    }
```

Primary per-user paths used by most pages:

```text
users/{email}
users/{email}/workouts/{logId}
users/{email}/config/trainingPlan
users/{email}/config/progressionPlan
users/{email}/config/activeSeason
```

Shared paths in the workout project

```text
exercises/metadata
exercises/catalog
```

The Body page queries `bodyMeasurements/{timestampId}` by `userId` in the separate body project.

Workout `date` is a UTC ISO 8601 string containing the year, month, day, hours, minutes, seconds, and milliseconds (for example, `2026-10-06T19:05:09.678Z`). New workouts use the time they are saved. Both the main workout edit modal and Data Explorer provide local date/time controls with seconds, using `js/workout-date.js` to convert back to UTC and preserve existing milliseconds. Date edits retain the document ID and use the existing revision-checked save transactions; `updatedAt` records when the edit was saved. Recent logs are reordered after date edits, and main-app season history excludes workouts moved before the season start.

## Exercise catalog publication

Edit `workouts/exercises.json` and run `node _scripts/publish-exercises.mjs --check` from the workouts directory to validate it locally. Keep exercise IDs stable. The SHA-256 input is compact JSON with recursively sorted keys, excluding the legacy `lastUpdatedDate`.

The production command in the site’s `netlify.toml` runs the Node publisher after Jekyll. It uses the production Builds secret `FIREBASE_SERVICE_ACCOUNT_JSON` and the Firestore REST API. A new hash increments the revision and writes both documents in one atomic commit conditional on the previous metadata version. Unchanged content reuses the revision. The publisher requires the previous publishing commit in the main branch history and rejects a lower exercise count. Restore an earlier catalog with a new commit, preserving IDs. A publication failure fails the production build. If website deployment fails after publication, retry the deployment with the same commit.

| Shared Firestore path | Fields |
| --- | --- |
| `exercises/metadata` | schemaVersion, revision, hash, exerciseCount, updatedAt (server timestamp), sourceCommit |
| `exercises/catalog` | schemaVersion, revision, exercises (map keyed by ID) |

The publisher stamps only the generated `_site/workouts/exercises.json` fallback and service worker cache name. The source file stays compatible with existing tooling. Preview and branch builds skip publication. The iPhone app stores a validated snapshot in Application Support and requires a signed-in connection on first use or after cache loss.

## Config Loading Flow

All four workout pages use `js/config.js`. They display the verified local catalog, check server metadata on load, foreground and reconnect, and download the shared catalog when needed. After an offline start or unavailable connection, the service worker’s copy can supply a missing or older cache. Permission failures never select the bundled copy. Exercise caching and workout submission are independent. Completing workouts still requires a connection.

User-owned configuration, such as `trainingPlan`, remains in Firestore with a local cache and bundled seed fallback.
Automatic Training Plan sync compares `lastGeneratedAt` in `training-plan.json` with the same field in Firestore inside a transaction. Firestore wins when its timestamp is equal or newer. A newer bundled plan increments `revision`, refreshes `updatedAt`, overwrites Firestore, and refreshes the local config cache. The Training Plan editor performs the same comparison before enabling edits, and editor saves update Firestore's `lastGeneratedAt`.
The manual Training Plan sync bypasses the local cache and uses the newer plan based on `lastGeneratedAt`. The separate Force Overwrite Firebase with Local action fetches `training-plan.json`, overwrites the user's Firestore `trainingPlan` document, and refreshes the local config cache.

```mermaid
sequenceDiagram
    participant Page as app/progression/data/editor page
    participant LS as localStorage
    participant JSON as bundled config JSON
    participant FS as Firestore

    Page->>LS: Read and verify the saved catalog
    alt online
        Page->>FS: Read exercises/metadata
        opt Cache missing, older or different hash at the same revision
            Page->>FS: Read exercises/catalog
            Page->>LS: Save after revision, count and hash checks
        end
    else offline or Firestore unavailable
        Page->>JSON: Check service worker fallback
        Note over Page,JSON: Prefer the newer valid copy
    end
    Note over Page,FS: Training and progression plans follow a separate policy
    Page->>JSON: Load bundled plan and version
    Page->>FS: Compare versions inside a transaction
    alt Server version equal or newer
        FS-->>Page: Use server plan
    else Server plan missing, invalid or older
        Page->>FS: Write bundled plan
    end
    Page->>LS: Cache confirmed plan
```

The diagram shows successful plan refreshes. If Firestore is unavailable, the logger and progression dashboard use a cached plan at least as recent as the bundled version, otherwise the bundled plan. The editor opens its cache read-only. The logger can reuse a valid active season for seven days. The dashboard checks Firestore on load.

Configuration files:

| File | Purpose |
| --- | --- |
| `exercises.json` | Catalog source keyed by exercise IDs like `ex001`. Optional `1repmaxformula` expressions use `w` for weight and `r` for reps. Netlify publishes this catalog to Firestore. |
| `training-plan.json` | Schedule and workout definitions. With `cycleLengthDays`, `schedule` lists the days in the rotation, including rest. The local date of `lastGeneratedAt` is Day 1. Plans without `cycleLengthDays` map Sunday through Saturday. `lastGeneratedAt` also determines which plan is newer during automatic sync. |
| `progression-plan.json` | Progression block metadata, target weights, baseline policy, and recommendation defaults. |

## Workout Logging Flow

1. Sign in online and load the plan, catalog and active season. The logger can reuse a matching saved season when offline.
2. Enter reps and weight and tap **Log** on the row. The timer starts with your first entry. **Focus mode** shows one exercise at a time. The set count opens exercise order and rest settings. Pauses stop elapsed time and rest. Completing a set starts a 90-second rest by default. Adjust it in 15-second steps or skip it. Focus requests a screen wake lock where supported.
3. A local draft saves set entries, checked rows, order, swaps, clocks and optional effort and notes. Drafts expire after 48 hours. Tap a checked row’s checkmark to reopen it and keep the values. After auto-advance, **Undo** returns to the previous exercise.
4. Open the exercise options beside the lift name for History, Coach and set controls. **Swap** ranks alternatives using movement, muscle tags, equipment and recent history. Session swaps stay in the draft. A confirmed plan change uses an online transaction against the loaded plan version. Entered rows must be cleared before a swap.
5. New scheduled logs can include a session ID, start time, duration in seconds, planned lifts, notes and effort. Older logs and manual entries can omit these fields. The recap compares working sets against earlier sessions and includes new records when present.

## Training insights and Body

The dashboard reuses the active season and requests earlier logs when a report needs them. Season comparisons require an earlier season with tagged workouts. Consistency uses the current training schedule from its anchor date. Historical plan edits can affect the comparison. The muscle map counts a working set for each matching region, so regional totals can overlap.

**Compare with workouts** on the Body page sends dated weight, waist and measured body fat through session storage in the same tab. Progression consumes the packet once, checking the verified account and a five-minute expiry. Body measurements stay in their own project. Relative strength uses a weight no more than 30 days before the lift. Lean mass is an estimate from weight and measured body fat.

## Offline saves and recovery

The logger records new workouts, including manual entries, in an account-specific IndexedDB queue. If local storage is unavailable, a confirmed server transaction is required. A retry uses the original document ID. Identical submissions count as success. A conflicting server copy stays intact and the local copy remains available for export. Editing or deleting saved logs still requires a connection.

Sync runs while the logger is open, on reconnect, when the tab becomes visible and on the next launch. A pending count stays visible until the queue clears. The logger saves the preceding season snapshot when it applies a confirmed edit, deletion or season change. Adding a workout keeps any earlier recovery snapshot intact. Clearing site data can erase drafts and unsynced workouts.

The JSON export includes the plans, active season, drafts, pending entries and available previous snapshot. Its scope is `all-workouts` for a successful online history read or `active-season` for a local fallback. The season and individual workout CSV downloads remain available.

## PWA / Offline Behavior

```mermaid
flowchart TD
    Install["service-worker install"] --> Cache["Cache ASSETS_TO_CACHE in seans-log-v42-catalog-REVISION"]
    Activate["service-worker activate"] --> Cleanup["Remove older seans-log caches"]
    Fetch["fetch event"] --> Shell{"network-first asset?"}
    Shell -->|yes| NetworkFirst["Network first; update cache; fallback to cache"]
    Shell -->|no| CacheFirst["Cache first; fallback to network"]
```

`NETWORK_FIRST_ASSETS` lists pages, scripts, styles, bundled plans and the manifest. Their URLs resolve relative to the worker at the site root or under `/workouts/`. Installation caches the catalog fallback and icon, plus fonts and Firebase modules when available. The manifest references the single 512 × 512 icon. Netlify redirects the old `maskable-icon.png` URL to `apple-touch-icon.png`. Jekyll excludes the test suite and archived tools from deployment.

## Local Firestore rules

The checked-in `firestore.rules` and `body-firestore.rules` grant read and write access across document paths to the signed-in owner with a verified email matching the address in the rules. The workout pages use `workout-c7be0`. The Body page uses `bodydata-7a30d`, and `firebase.body.json` selects its separate rules file. Deployment state is managed separately.

The live workout rules verified December 14, 2026 differ from the local wildcard policy. They allow email-matched access under `users/{email}`, owner reads of legacy workouts, and verified owner access to the two specific documents `exercises/metadata` and `exercises/catalog`. Preserve these paths when updating production rules. Netlify publishes via IAM, so a successful publication alone does not verify that a signed-in app can read the catalog.

## Static Asset / File Map

```text
workouts/
├── index.html                       # login and redirect gate
├── app.html                         # main workout logger
├── progression.html                 # progression dashboard
├── body.html                        # body metrics and PFRA scoring
├── data.html                        # workout data explorer/editor/export
├── training-plan-editor.html        # training plan editor
├── css/                             # base, shell, logger, session, offline, coach and progression styles
├── js/
│   ├── workout-app.js               # logger entry, page state and events
│   ├── navigation.js                # shared responsive navigation
│   ├── session-view.js              # live workout controls
│   ├── workout-session.js           # timing, substitutions and recap
│   ├── offline.js                   # retries and backup export
│   ├── insights.js                  # history indexing and reports
│   ├── insights-view.js             # charts, muscle map and day details
│   ├── muscles.js                   # muscle tags shared with substitutions
│   ├── workout-logic.js             # validation, calculations and output formats
│   ├── workout-storage.js           # drafts and workout transactions
│   ├── workout-auth.js              # workout project and owner check
│   ├── workout-firebase.js          # page startup, profile and Firestore paths
│   ├── workout-history.js           # active-season query and list updates
│   ├── workout-date.js              # dates and schedule rotation
│   ├── config-loader.js             # shared configuration loading
│   ├── config.js                    # shared Firestore exercise loader
│   ├── strength.js                  # safe lift-specific estimated-1RM formulas
│   ├── coach.js                     # progression recommendation engine
│   └── records.js                   # shared active-season PR calculations
├── _scripts/publish-exercises.mjs   # production catalog publisher
├── exercises.json                   # catalog publication source
├── training-plan.json               # bundled training plan
├── progression-plan.json            # seed progression targets
├── service-worker.js                # PWA cache logic
├── manifest.json                    # PWA manifest
├── firestore.rules                  # workout project rules
├── body-firestore.rules             # Body project rules
├── firebase.body.json               # Body project rules mapping
├── archivedStuff/                   # old plans/tools/stats pages
├── USAF_PFRA_Scoring.xlsx           # scoring reference asset
├── apple-touch-icon.png
└── sean.jpg
```

## External Dependencies

| Dependency | Used by | Purpose |
| --- | --- | --- |
| Firebase JS SDK `11.2.0` | HTML pages with auth/data | Auth, Firestore reads/writes |
| Google Fonts | UI pages | Bebas Neue, Space Mono, Outfit |
| Chart.js `4.4.7` | `body.html` | Body measurement charts |
| Browser Cache Storage | `service-worker.js` | PWA app-shell cache |
| Browser localStorage | app/config pages | Verified exercise catalog, user config cache and in-progress workout drafts |

## Operational Notes

- Use HTTPS or localhost for the service worker and Web Crypto integrity checks. The browser loads JavaScript modules directly. Netlify runs the publisher after Jekyll on production builds.
- The shared catalog cache key is `seans-log:workout-c7be0:exercises:v1`. A newer saved revision propagates to other open tabs through storage events.
- User configuration cache keys follow `seans-log:user-config:{email}:{configId}:v1`.
- Local drafts use `workoutProgress_{email}`. The workout name, rotation mode, occurrence and exercise IDs distinguish workouts. The saved snapshot keeps an unfinished workout accessible from Switch Day after a plan change.
- The training plan editor writes only `users/{email}/config/trainingPlan`.
