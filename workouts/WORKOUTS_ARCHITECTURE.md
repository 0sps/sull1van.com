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
        Migration["migrate-workouts-to-user.html<br/>legacy workout migration"]
        Coach["js/coach.js<br/>progression recommendation engine"]
        Seeds["exercises.json<br/>training-plan.json<br/>progression-plan.json"]
        PWA["manifest.json<br/>service-worker.js<br/>icons/images"]
    end

    subgraph Browser["Browser runtime"]
        SW["Service Worker<br/>cache seans-log-v38-catalog-REVISION"]
        LS["localStorage<br/>config cache + in-progress workout"]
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

    User --> Login
    Login --> Auth
    Auth --> App
    App --> Coach
    App --> Seeds
    Progression --> Seeds
    Data --> Seeds
    Editor --> Seeds
    App <--> LS
    Progression <--> LS
    Data <--> LS
    Editor <--> LS
    Body --> Charts
    Static --> SW
    SW --> Browser
    App <--> Firestore
    Progression <--> Firestore
    Data <--> Firestore
    Editor <--> Firestore
    Body <--> BodyStore
    BodyRules -. enforce .-> BodyStore
    Migration --> Firestore
    Rules -. enforce .-> Firestore
```

## Page Responsibilities

| File | Role | Main data touched |
| --- | --- | --- |
| `index.html` | Login screen and redirect gate. Uses Google sign-in and only redirects to approved local pages. | Firebase Auth only |
| `app.html` | Logger markup, Firebase sign-in and service worker registration. The entry module is `js/workout-app.js`. | `exercises/metadata`, `exercises/catalog`, `users/{email}`, `users/{email}/workouts`, `users/{email}/config/*`, `workoutProgress_{email}` |
| `progression.html` | Active-season progression dashboard. Queries only workouts on or after `activeSeason.startDate`, derives each lift's baseline from its first season performance, and shows season PRs, rolling seven-day activity, relative targets, and strength/load charts. | `exercises/metadata`, `exercises/catalog`, `users/{email}/workouts`, `trainingPlan`, `progressionPlan`, `activeSeason`, local config cache |
| `data.html` | Data explorer/editor/export tool for workout logs. Can edit/delete logs and validate against exercise config. | `exercises/metadata`, `exercises/catalog`, `users/{email}/workouts` |
| `training-plan-editor.html` | UI for editing the user's training plan config. Saves only `trainingPlan`; does not touch workout logs or in-progress workout state. | `exercises/metadata`, `exercises/catalog`, `users/{email}/config/trainingPlan`, local config cache |
| `body.html` | Body measurements dashboard, Chart.js visualization, and USAF/PFRA-style scoring tools. | Top-level `bodyMeasurements` collection filtered by `userId` |
| `migrate-workouts-to-user.html` | One-off migration utility from legacy top-level `workouts` collection to per-user `users/{email}/workouts`. | top-level `workouts`, `users/{email}/workouts`, `users/{email}` |
| `service-worker.js` | Network-first for pages, scripts, styles, plans and the manifest. Precache the offline exercise library and icon. | Cache Storage `seans-log-v38-catalog-REVISION` |
| `js/strength.js` | Shared formula classifier and estimated 1RM calculator. Treats `NONE` as rep-only, uses Epley for blank formulas, and uses the actual rep count in estimate calculations. | Exercise metadata and working sets supplied by page callers; no direct Firestore calls |
| `js/config-loader.js` | Shared app/progression config loader with injected Firebase and cache helpers. Preserves the app's force-refresh/readiness checks and each page's bundled-seed fallback policy. The training-plan editor retains its separate server-confirmed writable/read-only policy. | User configs and bundled JSON; page-owned cache helpers |
| `css/base.css` | Shared identical declarations for the logger, progression dashboard, and training-plan editor. Page scopes use zero specificity, and local styles retain their overrides. | No user data |
| `js/records.js` | Shared active-season PR evaluator and timeline. Uses estimated 1RM for formula-eligible exercises and max reps for `NONE` exercises. | Exercise metadata, active season start date, and in-memory season logs supplied by page callers; no direct Firestore calls |
| `js/coach.js` | Shared working-set recommendation engine and season chart snippets. Uses complete attempts to recommend repeat, increase, or a lighter step. See `COACH.md` for the decision rules. | Active-season history and plan inputs supplied by `app.html` and `progression.html`; no direct Firestore calls |
| `css/coach.css` | Shared coach presentation for the logger and progression dashboard: prescriptions, disclosures, status, dialog focus, and responsive layout. | No user data |

## Logger modules

Start in `js/workout-app.js` for UI events. To trace a save, follow `completeWorkout` into `buildWorkoutPayload` in `workout-logic.js`, then `saveWorkoutData` into `commitWorkout` in `workout-storage.js`.

| Module | Responsibility |
| --- | --- |
| `workout-app.js` | Manage page state, event handlers, screen updates and file downloads. |
| `workout-logic.js` | Validate entries, calculate totals, prepare submitted sets and format HTML, PR charts and CSV. |
| `workout-storage.js` | Read and write local drafts, migrate earlier keys, cache configuration and check revisions in Firestore transactions. |

## Firestore collections

```mermaid
erDiagram
    USERS ||--o{ USER_WORKOUTS : owns
    USERS ||--o{ USER_CONFIG : owns
    LEGACY_WORKOUTS ||--o{ USER_WORKOUTS : migrated_to
    AUTH_USER ||--o{ BODY_MEASUREMENTS : writes

    USERS {
        string email
        string displayName
        string photoURL
        string lastLoginAt
        string migratedFrom
        string migratedAt
    }

    USER_WORKOUTS {
        string id
        string date
        string workoutName
        int revision
        object exercises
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
        string updatedAt
    }

    LEGACY_WORKOUTS {
        string workoutId
        object payload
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

Additional collections:

```text
workouts/{workoutId}
bodyMeasurements/{timestampId}
```

The migration tool reads legacy records from `workouts/{workoutId}`. The Body page queries `bodyMeasurements/{timestampId}` by `userId` in its own project.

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

    alt exercises requested
        Page->>LS: read verified catalog
        Page->>FS: read exercises/metadata
        alt missing or changed
            Page->>FS: read exercises/catalog
            Page->>LS: persist verified revision
        else offline
            Page->>JSON: check installed fallback revision
        end
    else user config requested
        Page->>LS: read seans-log:user-config:{email}:{configId}:v1
        alt fresh user-config cache exists
            LS-->>Page: cached config
        else no fresh cache
            Page->>FS: get users/{email}/config/{configId}
            alt Firestore config exists
                FS-->>Page: user config
                Page->>LS: cache config with cachedAt
            else first load for this user/config
                Page->>JSON: fetch seed JSON
                JSON-->>Page: seed config
                Page->>FS: set users/{email}/config/{configId}
                Page->>LS: cache seed as user config
            else Firestore unavailable
                alt stale local cache exists
                    LS-->>Page: stale config fallback
                else
                    Page->>JSON: emergency bundled fallback
                end
            end
        end
    end
```

Configuration files:

| File | Purpose |
| --- | --- |
| `exercises.json` | Catalog source keyed by exercise IDs like `ex001`. Optional `1repmaxformula` expressions use `w` for weight and `r` for reps. Netlify publishes this catalog to Firestore. |
| `training-plan.json` | Schedule and workout definitions. With `cycleLengthDays`, `schedule` lists the days in the rotation, including rest. The local date of `lastGeneratedAt` is Day 1. Plans without `cycleLengthDays` map Sunday through Saturday. `lastGeneratedAt` also determines which plan is newer during automatic sync. |
| `progression-plan.json` | Progression block metadata, target weights, baseline policy, and recommendation defaults. |

## Workout Logging Flow

```mermaid
sequenceDiagram
    participant User
    participant App as app.html
    participant Coach as js/coach.js
    participant LS as localStorage
    participant FS as Firestore

    User->>App: opens app.html after login
    App->>FS: load or seed config documents
    App->>FS: read recent workouts and any remaining active-season history
    App->>LS: load the selected workout draft
    App->>Coach: calculate targets and recommendations
    User->>App: enter sets, reps and weights
    App->>LS: save the draft after each change
    User->>App: save workout
    App->>FS: submit workout in a transaction
    alt commit succeeds
        App->>LS: clear only the unchanged submitted draft
        App->>App: refresh workout, logs and stats
    else commit fails
        App->>App: keep the entered sets for retry
    end
```

## PWA / Offline Behavior

```mermaid
flowchart TD
    Install["service-worker install"] --> Cache["Cache ASSETS_TO_CACHE in seans-log-v38-catalog-REVISION"]
    Activate["service-worker activate"] --> Cleanup["Remove older seans-log caches"]
    Fetch["fetch event"] --> Shell{"network-first asset?"}
    Shell -->|yes| NetworkFirst["Network first; update cache; fallback to cache"]
    Shell -->|no| CacheFirst["Cache first; fallback to network"]
```

`NETWORK_FIRST_ASSETS` lists pages, scripts, styles, bundled plans and the manifest. Their URLs resolve relative to the worker at the site root or under `/workouts/`. Installation caches the catalog fallback and icon, plus fonts and Firebase modules when available. The manifest references the single 512 × 512 icon. The old `maskable-icon.png` URL remains available for compatibility.

## Local Firestore rules

The checked-in `firestore.rules` and `body-firestore.rules` grant read and write access across document paths to the signed-in owner with a verified email matching the address in the rules. The workout pages use `workout-c7be0`. The Body page uses `bodydata-7a30d`, and `firebase.body.json` selects its separate rules file. Deployment state is managed separately.

## Static Asset / File Map

```text
workouts/
├── index.html                       # login and redirect gate
├── app.html                         # main workout logger
├── progression.html                 # progression dashboard
├── body.html                        # body metrics and PFRA scoring
├── data.html                        # workout data explorer/editor/export
├── training-plan-editor.html        # training plan editor
├── migrate-workouts-to-user.html    # legacy migration helper
├── css/workout.css                  # workout logger styles
├── js/
│   ├── workout-app.js               # logger entry, page state and events
│   ├── workout-logic.js             # validation, calculations and output formats
│   ├── workout-storage.js           # drafts, configuration cache and transactions
│   ├── workout-date.js              # dates and schedule rotation
│   ├── config-loader.js             # shared configuration loading
│   ├── config.js                    # shared Firestore exercise loader
│   ├── strength.js                  # safe lift-specific estimated-1RM formulas
│   ├── coach.js                     # progression recommendation engine
│   └── records.js                   # shared active-season PR calculations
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
├── maskable-icon.png
└── sean.jpg
```

## External Dependencies

| Dependency | Used by | Purpose |
| --- | --- | --- |
| Firebase JS SDK `11.2.0` | HTML pages with auth/data | Auth, Firestore reads/writes, migration |
| Google Fonts | UI pages | Bebas Neue, Space Mono, Outfit |
| Chart.js `4.4.7` | `body.html` | Body measurement charts |
| Browser Cache Storage | `service-worker.js` | PWA app-shell cache |
| Browser localStorage | app/config pages | User config cache and in-progress workout drafts |

## Operational Notes

- Serve the site over HTTP or HTTPS. The logger uses relative module imports without a build step.
- User configuration cache keys follow `seans-log:user-config:{email}:{configId}:v1`.
- Local drafts use `workoutProgress_{email}`. The workout name, rotation mode, occurrence and exercise IDs distinguish workouts. The saved snapshot keeps an unfinished workout accessible from Switch Day after a plan change.
- The training plan editor writes only `users/{email}/config/trainingPlan`.
- The migration page copies legacy workouts into `users/{email}/workouts` in batches and annotates `users/{email}` with migration metadata.
