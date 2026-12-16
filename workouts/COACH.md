# Workout coach

The deterministic calculator in `js/coach.js` is shared by the workout logger and progression dashboard. It uses active-season working sets and the same strength calculator as the PR modal.

## Strength-based targets

For each lift, the coach estimates a one-rep max for every valid non-warmup set and takes the highest estimate across the supplied active-season history. It calls `WorkoutStrength.getBestEstimatedOneRepMax()`, the same selector used by `records.js`. The strongest estimate can come from a lighter set with more reps, rather than the heaviest logged load.

The coach converts that maximum into a load for the upper end of the scheduled rep range using `WorkoutStrength.calculateWeightForEstimatedMax()`. Both directions use the exercise's configured formula, with the same Epley fallback as PRs. Both directions use actual reps, including 15- and 20-rep sets and targets. The inverse calculation also uses the fallback if a configured formula is invalid.

The calculated strength reference rounds up to the next whole pound. The logger and dashboard use it as the starting point for a working load. Equipment settings, completed reps and time away from a lift can adjust today's prescription.

Working sets of 130, 145, 160, and 175 lb for eight reps yield a maximum Epley estimate of 221.67 lb from 175 × 8. The equivalent ten-rep load is 166.25 lb, displayed as 167 lb. Three sets of 130 × 10 do not earn progression against that reference.

An easier recent workout, ramp set, or back-off set cannot lower the season maximum. Recent history still determines confidence, but the confidence window does not restrict the strength reference.

## Lift guides

Both pages enable `useLiftGuides`. The logger shows the target above the set rows. Expand **Target** or **Return** to review the last working sets, milestone, history count and device settings.

- **Build reps.** Keep a uniform recent load at or above the reference once all required sets reach the bottom of the range. Aim for one additional rep in each set, capped at the upper end. A change in load starts at the bottom of the range again.
- **Match equipment.** Enter the increment, first available load and optional maximum in pounds, using the weight you actually log. Without a first load, the first increment is the starting point. For example, a first load of 5 lb and an increment of 10 lb give 5, 15, 25 and so on. Normal targets round up to the available setting and respect the maximum. When every required set at a uniform weight reaches the top of the range, the next target takes the higher of the calculated reference and one configured step above that weight. Blank fields leave the equipment grid disabled.
- **Ease back in.** After more than 21 days away, the default return target takes 10% off the reference or last uniform weight, whichever is lower. It rounds down to an available load within the equipment limits. The break threshold and reduction can be adjusted separately per lift. Rep-only exercises reduce the last rep counts instead.
- **Understand confidence.** The guide counts sessions with enough valid working sets in the chosen lookback period. Two or more complete sessions yield high confidence. A return after a break takes priority.
- **Review trends.** The last three sessions must fall within 21 days, on distinct days, with matching valid working sets and loads in the same order. A plateau means neither later session exceeded the first session's total reps. Two successive drops totaling at least 10% are marked as a decline instead. If two or more lifts meet the decline rule, Progression prompts a review of possible fatigue. Different loads, changed set counts or incomplete planned sessions skip the comparison.

Settings stay in local storage under a separate key for each account and exercise. A failed settings save leaves the existing values in place. Logged sets, the season best and PRs are unchanged by preferences.

## Completion and progression

The logger starts multi-set lifts with a warmup and single-set lifts with a working set. Required working sets default to `max(1, sets - 1)`; callers can override this with `workingSets`. Removing rows cannot reduce the requirement. Optional extra rows cannot undo completed work.

The session prescription is met when the required number of valid working sets reach the recommended load and the lower rep bound. Strength progression is separate: finish the required working-set count and exceed the best season estimated max with a working set. Sets may use different weights and reps, and they do not need to form a consecutive run at the same load. A single new strength mark in an unfinished session does not earn a completed-session increase.

Live evaluation compares entered sets with the frozen historical reference supplied when the target was built. The next target uses the new best estimate and applies the same equipment rules as historical evaluation. A saved PR alone never adds an extra equipment step.

The Coach modal shows the source set and estimate, working-set completion, and estimated-strength progression. The progression dashboard uses the same calculated prescription. Session load references and season charts use the equivalent upper-rep load from each session's best estimate for strength-based lifts.

## History and exceptional cases

- Only valid dates within the active season and no later than now are used. History is sorted newest first and searched by lift rather than limited to a count of unrelated workouts.
- All matching lift entries within a workout contribute working sets. Warmups are excluded.
- Weights must be finite and positive, and reps must be positive integers. Missing, malformed, negative, and fractional entries cannot set a target or earn completion.
- A warmup-only or incomplete latest attempt stays visible. The season maximum still supplies the weight, and the action asks for a full session.
- A gap longer than `returnAfterDays` (21 by default) is labeled as returning. It does not erase the historical strength reference.
- Numeric ranges and fixed rep counts are supported. Timed entries, AMRAP, reversed ranges, and other text request rep-range setup.
- With no usable history, the coach asks for starting working sets instead of inventing a weight.

Lifts with `1repmaxformula: "NONE"`, `equipment: "Bodyweight"` or `targetMode: "bodyweight"` receive rep-only guides. They skip the weighted strength formula and load chart. The guide uses valid reps without requiring added weight and gives a per-set rep goal, including when the previous session fell below the prescribed range.

The shared exercise formula determines strength-based targets. Calendar goals remain chart references and do not force a heavier prescription.

## Progression rendering

Each full dashboard render builds one season snapshot. The season total counts records across the timeline, while the 14-day count uses recent PR events. The lift table reuses today's advice. Both charts use the selected row's daily values and baseline. Changing the lift only redraws the chart area.

## Loading and verification

Both pages supply their full loaded season history, exercise metadata, season start, plan, and unit/date helpers. The app queries the complete season on startup and whenever its start date changes. If the initial read fails, the logger uses a matching local snapshot when available. Without a snapshot it offers Retry. The coach indexes sessions by exercise and reuses prescriptions across cards and stats. Changes to the local day, history, season, training plan, progression plan or catalog invalidate the index. The chart filters the full session list to the last 14 days independently of the shorter confidence window. Workout saves reject future timestamps, and the PR tracker excludes any future-dated historical records.

`service-worker.js` uses cache `seans-log-v42-catalog-REVISION`. App pages, the coach, strength, and records modules, shared styles, and plans use network-first loading with cached offline fallback.

Run the tests from the repository root. They load the logger modules directly and were verified with Node.js 26.13.1.

```sh
node --test workouts/tests/*.test.cjs
```

Coach coverage includes ascending loads, strongest-estimate selection, PR formula parity, custom and invalid formulas, actual higher-rep calculations, historical reference retention, invalid inputs, incomplete sessions, live and saved progression, page rendering, and equipment steps, rep-only progression, return adjustments, scoped settings and multi-lift trends. Signed-in persistence and visual browser testing are separate checks.
