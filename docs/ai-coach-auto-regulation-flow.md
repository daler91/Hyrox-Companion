# AI Coach Auto-Regulation Flow

[Back to README](../README.md)

This document shows how the auto-coach updates workouts after new training evidence arrives. The current flow has three decision layers:

- **Load governor:** deterministic UTSS, ACWR, and biomechanical-overlap rules.
- **Plan adaptation:** the workout engine moves upcoming loads and paces to follow what the athlete actually logged (beat, met, missed, missed twice, returning from a break, a new best run) and the sessions that never happened (missed or skipped: the next one repeats the step). See [Workout Engine → Adapting the plan](ai-and-rag.md#adapting-the-plan-to-logged-sessions).
- **Provider coach:** AI-generated suggestions and review notes using the same training context, RAG materials, and training-style prompt rules.

The two rule-based layers run first, in that order: the adaptation skips any day the governor rewrote, and provider suggestions and review notes are filtered out for every day either rewrote, so deterministic edits from the athlete's own data are not overwritten by the model. The AI budget gates the provider layer only.

---

## What Triggers A Pass

Every producer goes through `enqueueAutoCoach` / `enqueueAutoCoachInBackground` in `server/services/autoCoachQueue.ts`, which owns the singleton key (`auto-coach:<userId>`) and the 60-second debounce window. Sharing one key is what collapses a burst of changes into one pass — and one AI bill — per athlete.

The enqueue is pg-boss's debounce (`sendDebounced`), not a bare `singletonKey` + `singletonSeconds`: that pair is a throttle, under which a window's job holds its slot while queued, running and completed, so a trigger landing after the job had started was dropped and its change never reviewed. The debounce queues exactly one more pass in the next window instead (AI12, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)).

Passes from two windows can still run at once on two instances. They never write at once: each pass takes a per-athlete advisory lock inside its write transaction, and there it re-checks every day it is about to write against the snapshot it read (see [Write Path And User Visibility](#write-path-and-user-visibility)).

| Trigger | Fired from |
| --- | --- |
| `workout-created` | `createWorkoutAndScheduleCoaching` |
| `workout-date-changed` | `updateWorkout`, when the date actually moves |
| `plan-day-completed` | `updatePlanDayStatus`, on the transition into completed |
| `plan-day-rescheduled` | `updatePlanDayWithCleanup` / `updatePlanDayStatus`, on a date change; folding or shortening a missed session, and undoing that (`server/services/missedRecovery/index.ts`) |
| `logged-sets-edited` | a set added, patched, or deleted on an existing workout log, when the athlete has the AI coach on |
| `plan-day-missed` | the hourly tick, for each athlete the missed-session sweep marked a key or supporting session for (`coachAthletesAfterMissedSweep`); `updatePlanDayStatus`, when such a session is marked missed directly or a missed one is put back to planned without a new date |
| `plan-day-skipped` | `updatePlanDayStatus`, when a key or supporting session is skipped or a skip is taken back |
| `missed-session-let-go` | letting a missed session go (`server/services/missedRecovery/index.ts`) |

The last three are what make the plan answer a session that did not happen. Before them a miss started nothing: the sweep flipped the day to `missed`, and the sessions after it were looked at again only when the athlete next logged. The sweep (`markMissedPlanDays`) remembers the plans that lost a session the plan leans on, and the tick that follows asks for their athletes once (`takeAthletesToCoachAfterMiss`): only those with the AI coach on and a workout logged in the last two weeks, so an abandoned plan, which misses a session every night, does not run the model for nobody. The sweep also runs at boot, before the queue is up; those athletes wait for the first tick. Each of those sends is awaited: an athlete the queue refuses has their plans put back on the list (`keepAwaitingCoachAfterMiss`), so the next tick tries again rather than leaving the miss unanswered until they next log. Skipping an optional session or a rest day queues nothing, and neither does taking a let-go back, which changes nothing the adaptation reads. Every trigger that comes from a session the plan follows stopping, or starting, being one that is not happening is retried the same way, whatever it is called: a skip or a skip taken back, a day marked missed, a let-go, and a missed or skipped session moved, folded, shortened or put back (`statusChangeCoachTrigger`'s `followed`, `enqueueCoachAfterPlanDayMove`, `server/services/missedRecovery/index.ts`). They come from a request, with no log on its way to bring the coach back, so a send the queue refuses puts the plan on the same waiting list (`enqueueMissedSessionCoachInBackground`) and the next tick queues the pass.

`logged-sets-edited` is what keeps a corrected session honest. Editing a completed workout's sets used to drop the analytics caches and stop there, leaving the coach note and the adherence percentage describing the sets that were replaced — so the only way to re-run either was to reopen the day, which on a Strava-linked day splits the recording back out into its own entry. The re-derivation lives in `refreshDerivedStateAfterLoggedSetChange`, which also rewrites the adherence snapshot.

It does not multiply passes across a logging session: logging a planned day edits plan-day sets and an ad-hoc session is created whole on save, so neither reaches this trigger. Only the review surface for an already-completed workout does.

---

## End-To-End Flow

```mermaid
flowchart TD
    A["User logs a workout, moves a scheduled one,<br/>or edits the sets on one already logged"] --> B["Server writes the workout,<br/>plan-day date change, or set edit"]
    B --> C["Queue auto-coach job<br/>pg-boss: auto-coach<br/>debounced per user, 60s window"]
    C --> D["triggerAutoCoach(userId)<br/>server/services/coachService.ts"]

    D --> E{"AI coach enabled?"}
    E -- "No" --> Z1["Return adjusted: 0"]
    E -- "Yes" --> F["Check AI budget<br/>(gates the provider layer only)"]
    F --> G["Set users.isAutoCoaching = true"]

    G --> H["buildTrainingContext(userId)<br/>server/services/ai/index.ts"]
    H --> I["Build upcoming workout inputs<br/>next 7 planned days"]
    I --> L["Build deterministic load-governor suggestions<br/>buildLoadGovernorSuggestions(...)"]
    L --> M["Collect workout IDs modified by governor"]
    M --> AD["Adapt the plan to new logs<br/>computePlanAdaptation → adaptPlan<br/>(skips governor days)"]
    AD --> NU{"Budget allowed, text provider configured<br/>and any upcoming planned day?"}
    NU -- "No" --> Z3["Apply governor + adaptation only"]
    NU -- "Yes" --> J["Resolve training style<br/>and retrieve RAG coaching materials"]
    J --> J2["Build CoachNoteInputs audit metadata"]
    J2 --> K["Analyze safety signals"]

    K --> N["Generate provider workout suggestions<br/>Gemini / configured text provider"]
    N --> O["Apply safety layer and repeat-suppression filters"]
    O --> P["Drop provider suggestions for governor- or adaptation-modified workouts"]

    P --> Q["Prepare structured suggestions<br/>parse rows when workout has exercise table"]
    Q --> R["Merge governor suggestions first, then provider suggestions"]
    R --> S["Generate review notes for unchanged workouts"]
    S --> T["Apply all changes in DB transaction<br/>(suggestions, review notes, then the adaptation:<br/>text, note, set loads, training_plans.engine_state)"]

    T --> U{"Workout has structured exercise rows?"}
    U -- "Yes" --> V["Replace or append exercise_sets rows<br/>table-first write"]
    U -- "No" --> W["Update plan_days mainWorkout/accessory/notes text"]

    V --> X["Persist aiSource, aiRationale, aiInputsUsed"]
    W --> X
    X --> Y["Timeline shows coach note, source badge, and input chips"]
    Y --> AA["Finally reset users.isAutoCoaching = false"]
    Z1 --> AA
    Z3 --> AA
```

---

## Training Context Inputs

`buildTrainingContext` is the shared context builder used by auto-coach suggestions, review notes, and coach-facing prompt flows.

```mermaid
flowchart LR
    subgraph DB["Database and Storage Reads"]
        T1["timeline.getTimeline(userId)"]
        T2["plans.getActivePlan(userId)"]
        T3["users.getUser(userId)"]
        T4["timeline.getUpcomingPlannedDays(userId, 7)"]
        T5["analytics.getWorkoutLogsByDateRange(userId, last 70 days)"]
        T6["analytics.getAllExerciseSetsWithDates(userId, last 70 days)"]
        T7["analytics.getExerciseLoadTags()"]
        T8["timelineAnnotations.list(userId)"]
        T9["athleteFacts.listActive(userId)"]
    end

    subgraph Derived["Derived Coaching Signals"]
        D1["Recent workouts"]
        D2["Structured exercise stats"]
        D3["RPE trend and fatigue flag"]
        D4["Station gaps"]
        D5["Plan phase"]
        D6["Weekly volume trend"]
        D7["Progression flags"]
        D8["Training state decision tree"]
        D9["Load governor overview<br/>UTSS, ACWR, restrictions"]
        D10["Exercise selection brief<br/>familiar lifts, needs + candidates,<br/>substitutes, week shape"]
    end

    subgraph Context["TrainingContext"]
        C1["Athlete totals and adherence"]
        C2["Active plan and goal"]
        C3["Upcoming planned workouts"]
        C4["Recent completed workouts"]
        C5["Structured exercise rows"]
        C6["coachingInsights"]
        C7["exerciseSelection"]
        C8["Declared absences, athlete card<br/>and standing constraints note"]
    end

    T1 --> D1
    T1 --> D2
    T1 --> D3
    T1 --> D4
    T1 --> D7
    T2 --> D5
    T3 --> D6
    T1 --> D8
    T2 --> D8
    T8 --> D8
    T3 --> D4
    T9 --> D4
    T9 --> D10
    T3 --> C8
    T8 --> C8
    T9 --> C8
    T4 --> C3
    T5 --> D9
    T6 --> D9
    T7 --> D9
    T2 --> D10
    T3 --> D10
    T4 --> D10
    T6 --> D10
    D4 --> D10

    D1 --> C4
    D2 --> C5
    D3 --> C6
    D4 --> C6
    D5 --> C6
    D6 --> C6
    D7 --> C6
    D8 --> C6
    D9 --> C6
    D10 --> C7

    T1 --> C1
    T2 --> C2
```

---

## Load Governor Decision Flow

The mechanical governor converts completed training history into a unified load model, then turns active restrictions into deterministic edits.

```mermaid
flowchart TD
    A["70-day workout_logs + exercise_sets"] --> B["Normalize exercise tags<br/>exercise_load_tags + defaults"]

    B --> C["Calculate strength stress score<br/>SSS = tonnage * RPE factor * exercise modifiers<br/>a weight on a pull-up, lunge or wall ball<br/>is added to the body's share"]
    B --> D["Calculate cardio stress score<br/>CSS = minutes * inferred intensity<br/>logged duration, else estimated from the sets"]

    C --> E["Daily UTSS<br/>SSS + CSS"]
    D --> E

    E --> F["Vector loads per day"]
    F --> F1["posterior_chain"]
    F --> F2["anterior_chain"]
    F --> F3["unilateral_stability"]
    F --> F4["elastic_tendon"]

    E --> G["ACWR<br/>acute EWMA (7-day) / chronic EWMA (28-day)"]
    G --> H{"ACWR zone"}
    H -- "under 14 days since the first log" --> H0["Insufficient data<br/>no ACWR restriction"]
    H -- "< 0.8, and the last 7 days<br/>under 0.8 of the usual week" --> H1["Undertraining<br/>3-day on-ramp"]
    H -- "0.8 to 1.3" --> H2["Sweet spot<br/>no governor edit"]
    H -- "1.3 to 1.5" --> H3["Yellow load<br/>2-day soft downshift"]
    H -- "> 1.5" --> H4["Danger<br/>4-day intensity lock"]

    F1 --> I1{"High posterior load<br/>today or yesterday?"}
    I1 -- "Yes" --> R1["posterior_chain_velocity_lock<br/>block hills, sprints, high-velocity intervals"]

    F2 --> I2{"High anterior load<br/>today or the 2 days before?"}
    I2 -- "Yes" --> R2["anterior_chain_braking_guard<br/>downshift downhill, long-road, braking-heavy runs"]

    F4 --> I3{"Elastic tendon total high<br/>rolling 7 calendar days?"}
    I3 -- "Yes" --> R3["elastic_tendon_speed_guard<br/>downshift speed, track, plyometrics"]

    H1 --> R4["acwr_onramp"]
    H3 --> R5["acwr_yellow_guard<br/>soften near-term high-intensity work"]
    H4 --> R6["acwr_danger_lock"]

    R1 --> S["Scan upcoming workouts<br/>most severe rule first, one edit per day"]
    R2 --> S
    R3 --> S
    R4 --> S
    R5 --> S
    R6 --> S

    S --> T{"Upcoming session conflicts<br/>with active restriction?"}
    T -- "No" --> U["No deterministic edit"]
    T -- "Yes" --> V{"Downshift mode of the rule"}
    V -- "recovery: velocity lock,<br/>speed guard, danger lock" --> W1["Replace with a flat, low-intensity run<br/>as far, or as long, as all the day's running<br/>30 min when the day had no run to speak of"]
    V -- "reduce: braking guard,<br/>yellow guard" --> W2["Keep the session, drop about a third<br/>of the sets of each exercise<br/>(a notes cue when no row can be trimmed)"]
    V -- "cap: on-ramp" --> W3["Keep the session, drop about a fifth<br/>of the sets, on at most 3 sessions"]
    W1 --> X["aiSource = load_governor<br/>aiRationale explains why"]
    W2 --> X
    W3 --> X
```

A log with no duration (every session closed with **Mark complete**, and any form log that leaves the field empty) is scored on the minutes its sets add up to: their time when they hold one, otherwise their distance at the exercise's default pace. A typed duration wins, and a log with neither a duration nor sets scores nothing. The body-system model reads the same number (`server/services/trainingLoad/sessionMinutes.ts`), so the two never disagree about how long a session was.

---

## Write Path And User Visibility

```mermaid
sequenceDiagram
    participant Job as Auto-coach job
    participant Coach as coachService
    participant LG as trainingLoadGovernor
    participant Provider as Text AI provider
    participant DB as PostgreSQL
    participant UI as Timeline card

    Job->>Coach: triggerAutoCoach(userId)
    Coach->>LG: buildLoadGovernorSuggestions(loadGovernor, upcomingWorkouts)
    LG-->>Coach: deterministic suggestions first
    opt over budget, or no text provider configured (missing key, AI switched off)
        Coach->>DB: apply the governor and the adaptation only
        Coach-->>Job: complete (a retry could not help)
    end
    Coach->>Provider: generateWorkoutSuggestions(trainingContext, upcomingWorkouts)
    Provider-->>Coach: provider suggestions ([] means nothing to change), or a failure
    Coach->>Coach: filter provider suggestions for governor- and adaptation-modified days
    Coach->>DB: transaction begins
    Coach->>DB: per-athlete advisory lock, then lock target days FOR UPDATE
    Coach->>Coach: drop every day (and the whole adaptation) that changed since the snapshot
    alt load-governor suggestion and structured rows exist
        Coach->>DB: replace exercise_sets rows
        Coach->>DB: update plan_days AI metadata
    else provider suggestion and structured parse succeeds
        Coach->>DB: replace or append exercise_sets rows
        Coach->>DB: update plan_days AI metadata
    else text-only workout or provider structured parse unavailable
        Coach->>DB: update plan_days text field
        Coach->>DB: update plan_days AI metadata
    end
    Coach->>DB: write review notes for unchanged days (none after a failed model call; a safety note still goes)
    Coach->>DB: transaction commits
    alt the suggestions call failed for any reason other than configuration
        Coach-->>Job: throw, so pg-boss retries the pass
    else it failed on the provider's configuration (AiConfigurationError)
        Coach-->>Job: complete (a retry could not help)
    else it succeeded, even if the review-note call failed
        Coach-->>Job: complete
    end
    DB-->>UI: client polls the user every 2 s while isAutoCoaching is set, then reloads the timeline
    UI-->>UI: show source badge, rationale, and input chips
```

---

## Plan Adaptation

`server/services/planAdaptationService.ts` reads the active plan (with `engine_state`), its remaining planned days and their exercise rows, and the athlete's last 70 days of logs and sets, and hands them to `adaptPlan()` (`server/services/workoutEngine/adaptation.ts`), which is pure. The result is written inside the same transaction as everything else:

```mermaid
flowchart TD
    A["New training logs from the last 10 days<br/>not in engine_state.adaptedLogIds"] --> B["Per lift in each log:<br/>compare with plannedReps / plannedWeight"]
    B --> K{"Which kind of session?<br/>(exposures.ts)"}
    K -- "Working session" --> C{"Outcome"}
    K -- "Light day, went badly" --> HL["Hold the light days only"]
    K -- "Deload, went badly" --> HD["Back to the load it<br/>eased off from"]
    K -- "Light day or deload,<br/>went well" --> R3
    C -- "Beat it" --> R1["Raise upcoming loads<br/>by the surplus, ≤ 5%"]
    C -- "Met, RPE ≤ 6" --> R2["Raise one step, +2.5%"]
    C -- "Met, RPE ≥ 9" --> H1["Hold next session at the load"]
    C -- "Missed" --> H2["Hold at the missed load"]
    C -- "Missed same prescription twice" --> D1["Deload 10%"]
    C -- "Ad-hoc, stronger than plan" --> R3["Catch up, ≤ 5%"]
    R1 & R2 & R3 --> G{"Fatigued, taper<br/>or race week?"}
    G -- "Yes" --> N1["No raise"]
    G -- "No" --> W["Rewrite loads in exercise_sets<br/>and the lift's text line<br/>(sessions in the next 21 days)"]
    H1 & H2 & D1 & HL & HD --> W2["Cap next session; later ones resume +2.5%/week"]
    W2 --> W
    A --> BR["Lifts not trained for 2+ weeks:<br/>return at the last working load, less 2.5%<br/>per further week off, 10% at most"]
    BR --> W2
    MS["Key or supporting sessions that never happened<br/>(missed, skipped) in the last 14 days,<br/>not in engine_state.adaptedMisses"] --> MH["Per lift: hold the next session that climbs<br/>past the missed load at that load;<br/>later ones follow at 2.5%/week"]
    MH --> W
    MS --> ML["Long run: the next one that builds past the<br/>missed distance repeats it;<br/>later ones follow at 8%/week"]
    ML --> LR["Rewrite the long-run row's distance<br/>and the day's text where it states it once"]
    LR --> Z
    MB["A held session is back in the plan<br/>(folded, un-skipped, logged late)"] --> MR["Restore the loads the hold lowered,<br/>where a set still reads what it wrote"]
    MR --> W
    A --> RUN{"New best run effort?"}
    RUN -- "Yes, not fatigued" --> P["Rescale every written pace<br/>in the remaining plan"]
    W --> Z["plan_days: aiSource progression,<br/>aiRationale, progressionChanges"]
    P --> Z
    Z --> S["engine_state: adaptedLogIds, runVdot,<br/>runVdotMovedOn, adaptedMisses, missHolds"]
```

---

## Source Map

| Area | Primary files |
| --- | --- |
| Auto-coach job worker | `server/queue.ts` |
| Enqueue, singleton key and debounce window | `server/services/autoCoachQueue.ts` |
| Write-time lock and snapshot re-check | `server/services/autoCoachWriteGuard.ts` |
| Workout creation trigger | `server/services/workoutService/workouts.ts` |
| Reschedule trigger | `server/services/planService.ts` |
| Auto-coach orchestration | `server/services/coachService.ts` |
| Shared training context | `server/services/ai/index.ts`, `server/gemini/types.ts` |
| Provider suggestion prompt | `server/gemini/suggestionService.ts` |
| Exercise selection brief (which exercise to choose or swap to) | `server/services/ai/exerciseSelection.ts`, `server/prompts/exerciseSelection.ts` |
| Deterministic load math + ACWR/restrictions | `server/services/trainingLoadService.ts` (daily loads, restrictions), `server/services/trainingLoad/stressScores.ts` (SSS, CSS), `server/services/trainingLoad/loadDynamics.ts` (EWMAs, ACWR and its zones) |
| Load-governor suggestion builder (`buildLoadGovernorSuggestions`) | `server/services/trainingLoadGovernor.ts` |
| Plan adaptation stage (reads, writes) | `server/services/planAdaptationService.ts` |
| Plan adaptation rules (pure) | `server/services/workoutEngine/adaptation.ts` (logs, breaks, runs), `server/services/workoutEngine/missedSessions.ts` and `missedLongRun.ts` (sessions that never happened: lifts, and the long run), `server/services/workoutEngine/adaptationWorking.ts` (applying a decision), `server/services/workoutEngine/paceRewrite.ts`, `shared/progression.ts` |
| Coach pass after the missed-session sweep | `server/storage/plans.ts` (`markMissedPlanDays`, `takeAthletesToCoachAfterMiss`, `keepAwaitingCoachAfterMiss`), `server/services/autoCoachQueue.ts` (`coachAthletesAfterMissedSweep`), `server/emailScheduler.ts` |
| Plan engine state (`training_plans.engine_state`) | `shared/schema/tables.ts`, `shared/schema/types/plans.ts`, `migrations/0103_training_plans_engine_state.sql` |
| Exercise load tag schema | `shared/schema/tables.ts`, `migrations/0049_exercise_load_tags.sql` |
| Coach-note metadata type | `shared/schema/types/plans.ts` |
| Timeline coach note UI | `client/src/components/timeline/timeline-workout-card/CoachNote.tsx` |
| Training overview load chart | `client/src/components/analytics/training-overview/AcwrTrendChart.tsx` |

---

## Important Behavior Guarantees

- Governor suggestions are prepared before provider suggestions.
- Governor-modified workouts are excluded from provider modification output.
- Load-governor edits stay table-first on structured workouts; if a structured governor write cannot be prepared, it does not silently fall back to text.
- Provider suggestions are written as structured `exercise_sets` rows on a day that has them. When a suggestion for such a day yields no rows (the parse fails or returns nothing), it is dropped and the day gets a review note instead, because its card shows the rows, not the text; a coach note there would describe a change the athlete never sees (AI30, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)). A day with no rows, and a notes cue on any day, is still written as text.
- A day the plan's race date sets (the race, the shakeout before it, recovery after) reaches the coach flagged `raceDerived`. The model sees it, marked as fixed, but no stage writes to it: no governor downshift, no model change and no review note, so its generated text is never saved over the stored day (AI29).
- Deterministic governor writes use `aiSource: "load_governor"`.
- The plan adaptation runs after the governor and never touches a day the governor rewrote; its writes use `aiSource: "progression"` with `lastModification.kind: "auto_progression"`, and provider suggestions and review notes skip those days.
- The AI budget gates only the provider layer: over budget, the governor and the adaptation still apply.
- A failed model call is never read as "nothing to change" (AI8, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)). When the suggestions call fails, the pass writes the governor, the adaptation and any safety note, writes no review notes, and fails the job so pg-boss retries it. When only the review-note call fails, the model's changes stand, the unchanged days get no note this pass, and the job completes, since a retry would re-run the suggestions on days they already changed. With no text provider configured for the reasoning model (a missing API key, no reasoning model, or `AI_FEATURES_ENABLED=false`) the model is not called: the rule-based stages apply and the job completes, as over budget. A configuration error the call itself runs into ends the same way, without a retry.
- Each logged workout is adapted into the plan once (`engine_state.adaptedLogIds`); a plan's own recent history is marked as already reflected when it is generated.
- Each session that never happened is followed once too (`engine_state.adaptedMisses`), so a load the athlete puts back after a hold is not lowered again. One with a step no session in range answers yet stays uncounted and is asked again on later passes, without holding a second time what it already holds. A hold only lowers loads, so it applies while fatigued and inside a taper; it is taken back when the session returns to the plan ahead of the sessions held for it, and only on sets that still read what it wrote (`engine_state.missHolds`).
- A held day says so on its card for as long as the hold is the engine's last word on it: `aiInputsUsed.missedSessionHold` survives the review notes and model edits written on the day afterwards, the same way `lastModification` does.
- A missed session never adds work. The model may repeat a step or convert one nearby session into a shorter version of a lost key session, replacing that session's work; it may not put the missed session back or grow a week past what was planned (`SUGGESTIONS_PROMPT` hard constraints).
- The adaptation never raises a load while the governor reports yellow/danger load or the RPE trend flags fatigue, nor inside a taper or race week, and one session moves loads by at most +5% / -10% of what it was prescribed. A light day never moves the heavy days, and neither a light day nor a deload raises the plan for feeling as easy as it was meant to. A pass that adapts several logs together still raises a load by at most +5%, and each custom lift is matched by its label, never by the shared name "custom".
- ACWR yellow now creates a medium-priority, short-window soft downshift for high-intensity sessions instead of only surfacing passive metadata.
- The visible timeline note keeps the rationale and input audit metadata on `plan_days.aiRationale` and `plan_days.aiInputsUsed`.
- Users can still manually edit any downshifted workout afterward.
- The vector rules (hamstring, quad and Achilles) act only on running and plyometric work; the ACWR rules act on hard work in any sport, and on strength. A day with an exercise table is a running day when the table or the title holds a run, or when the workout text outright names a hard or long one the table is missing ("then a 4 km tempo run"; a warm-up jog or a word in the notes is not enough). A text-only day is one when it names a run (a race simulation counts), or names hard work and no other sport, and a hard run when the hard words are about the run: "SkiErg threshold" and "Tempo back squat" are not. What the text rules out ("avoid hills") does not count.
- A day the governor already downshifted is held on later passes, not downshifted again: the cut is measured once, from the athlete's prescription, never from the governor's own output. A reduced day can still escalate to a recovery run (AI14).
- The recovery run is as long as all the running rows of the day together (6 x 800 m is 4.8 km), each read through its own unit stamp and written in the athlete's unit. It carries a distance or a time, never both (that would prescribe the pace) and never neither: a distance when every running row has one, otherwise a time, with any distances counted at recovery pace. A text-only run day takes the minutes its text states. A day with less than 10 minutes of easy running gets 30 minutes. The day's text states the same length as its row.
- Every structured `replace`, and a `replace` of the main workout on a day with no exercise table, keeps what it swapped out as the day's "Originally planned" record (the first one only, unless a conversion retitles the day). On a table-backed day an accessory-only `replace` is refused, because the table's rows carry no main/accessory section; the day gets a review note instead, and the manual Apply returns `structured_partial_replace` (AI13).
- Review notes and non-fatigue edits carry the day's `lastFatigueReduction`, `lastModification` and `replacedPrescription` forward, so the repeat-fatigue guard keeps its record (AI15).
- The pass writes from a snapshot taken before its model calls, so inside the write transaction it locks the target days and skips any day the athlete (or another pass) changed in the meantime; the adaptation is dropped whole if one of its days or the plan's `engine_state` moved, leaving its logs for the next pass (AI16).
