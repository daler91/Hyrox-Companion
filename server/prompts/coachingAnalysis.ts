import {
  BODY_SYSTEM_META,
  describeBodySystemDivergence,
  isNotableBodySystem,
} from "@shared/bodySystemLoad";
import type {
  BodySystem,
  BodySystemLoadOverview,
  BodySystemLoadStatus,
  BodySystemLoadSummary,
  TrainingLoadOverview,
} from "@shared/schema";

import type { TrainingContext } from "../gemini/types";
import { sanitizeUserInput } from "../utils/sanitize";
import { dayOffsetLabel, weekdayDate } from "./coachingContext";

type CoachingInsights = NonNullable<TrainingContext["coachingInsights"]>;

/**
 * Shared renderer for the COACHING ANALYSIS block. Used by BOTH the
 * conversational chat / Coach-Insights prompt (server/prompts.ts
 * buildSystemPrompt) and the auto-coach suggestion / review-note prompts
 * (server/gemini/suggestionService.ts), so the two paths never drift. Every
 * block self-suppresses when its signal is unremarkable to keep the prompt
 * bounded for calm athletes.
 */

const FATIGUE_FLAG_TEXT = `. FATIGUE FLAG ACTIVE - analyze the upcoming workout fit before reducing volume.`;
const UNDERTRAINING_FLAG_TEXT = `. UNDERTRAINING FLAG ACTIVE — athlete needs more intensity.`;

function formatRpeTrend(insights: CoachingInsights): string {
  if (insights.rpeTrend === "insufficient_data") {
    if (insights.avgRpeLast3 == null) {
      return `RPE TREND: Insufficient data (fewer than 3 workouts with RPE logged).`;
    }
    // A trend compares the last 3 rated workouts with at least 2 before them,
    // so it needs 5. With 3 or 4, computeRpeTrend still averages the last 3
    // and sets the absolute flags (RPE 8+ or 4-), and aiModificationGuard acts
    // on the fatigue flag, so the model has to see them too. This line used to
    // say "fewer than 3" and stop before either flag (D10, REFACTORING_REVIEW
    // 2026-09-23).
    let line = `RPE TREND: Insufficient data for a trend (fewer than 5 workouts with RPE logged; avg ${insights.avgRpeLast3} last 3 workouts)`;
    if (insights.fatigueFlag) line += FATIGUE_FLAG_TEXT;
    if (insights.undertrainingFlag) line += UNDERTRAINING_FLAG_TEXT;
    return line;
  }

  let rpeLine = `RPE TREND: ${insights.rpeTrend.toUpperCase()}`;
  if (insights.avgRpeLast3 != null) rpeLine += ` (avg ${insights.avgRpeLast3} last 3 workouts`;
  if (insights.avgRpePrior3 != null) rpeLine += ` vs ${insights.avgRpePrior3} prior 3`;
  if (insights.avgRpeLast3 != null) rpeLine += `)`;
  if (insights.fatigueFlag) rpeLine += FATIGUE_FLAG_TEXT;
  if (insights.undertrainingFlag) rpeLine += UNDERTRAINING_FLAG_TEXT;
  // A bare trend with neither flag set used to be handed over uninterpreted,
  // and the model filled the gap the wrong way round — reading a FALLING RPE
  // back to the athlete as a sign of "accumulating fatigue". The direction is
  // not ambiguous, so state it rather than leaving it to be guessed at.
  else if (!insights.fatigueFlag && insights.rpeTrend === "falling")
    rpeLine += `. Sessions are being reported as EASIER than before — a deload, a lighter block, or improving fitness. It is not evidence of accumulating fatigue; that shows up as RPE RISING at the same workload.`;
  return rpeLine;
}

function formatStationGapEntry(
  g: CoachingInsights["stationGaps"][0],
  severity: "critical" | "high",
): string {
  if (severity === "critical") {
    const label =
      g.daysSinceLastTrained === null ? "NEVER TRAINED" : `${g.daysSinceLastTrained} days`;
    return `${g.station} (${label} — CRITICAL)`;
  }
  return `${g.station} (${g.daysSinceLastTrained} days — needs attention)`;
}

function formatStationGaps(stationGaps: CoachingInsights["stationGaps"]): string {
  const criticalGaps = stationGaps.filter(
    (g) => g.daysSinceLastTrained === null || g.daysSinceLastTrained >= 14,
  );
  const highGaps = stationGaps.filter(
    (g) =>
      g.daysSinceLastTrained != null && g.daysSinceLastTrained >= 10 && g.daysSinceLastTrained < 14,
  );
  const okCount = stationGaps.filter(
    (g) => g.daysSinceLastTrained != null && g.daysSinceLastTrained < 10,
  ).length;

  const gapParts: string[] = [];
  for (const g of criticalGaps) gapParts.push(formatStationGapEntry(g, "critical"));
  for (const g of highGaps) gapParts.push(formatStationGapEntry(g, "high"));

  if (okCount > 0 && gapParts.length > 0) {
    gapParts.push(`${okCount} exercises OK (<10 days)`);
  } else if (gapParts.length === 0) {
    gapParts.push(`All exercises trained within 10 days — good coverage.`);
  }

  return `EXERCISE GAPS: ${gapParts.join(", ")}`;
}

/**
 * Map TSB ("Form") to a short fatigue/freshness label. Thresholds are aligned
 * with computeRaceReadiness's bands (race-prediction service) so the coach's
 * day-to-day Form language never contradicts its taper guidance — borrowed as
 * thresholds only, not by importing the readiness function.
 */
function tsbLabel(tsb: number): string {
  if (tsb >= 15) return "well-rested / peaked";
  if (tsb >= 5) return "fresh";
  if (tsb >= -10) return "balanced";
  if (tsb >= -25) return "fatigued — carrying load";
  return "very fatigued — recovery bias";
}

/**
 * Surface the load governor as a binding auto-regulation block — but only when
 * it is actionable (active restrictions, a yellow/danger ACWR zone, notable
 * Form/TSB, or an elevated monotony zone). Returns null otherwise so
 * sweet-spot / insufficient-history athletes get an unchanged prompt. The
 * restriction `rationale` strings already name exactly what to avoid, so they
 * are reused verbatim.
 */
/** Append a block when it has something to say; a null block self-suppressed. */
function pushBlock(lines: string[], block: string | null): void {
  if (block) lines.push(block);
}

function formatAcwrLine(lg: TrainingLoadOverview): string | null {
  if (lg.acwr == null || lg.zone === "insufficient_data") return null;
  return `- ACWR ${lg.acwr.toFixed(2)} — ${lg.zone.replaceAll("_", " ").toUpperCase()} zone.`;
}

function formatFormLine(lg: TrainingLoadOverview, worthReporting: boolean): string | null {
  if (lg.tsb == null || !worthReporting) return null;
  return `- Form (TSB) ${lg.tsb >= 0 ? "+" : ""}${Math.round(lg.tsb)} — ${tsbLabel(lg.tsb)}.`;
}

function formatMonotonyLine(lg: TrainingLoadOverview): string {
  const monotonyStr = lg.monotony != null ? lg.monotony.toFixed(2) : "elevated";
  const strainStr = lg.strain != null ? `, strain ${Math.round(lg.strain)}` : "";
  const zoneLabel = lg.monotonyZone === "high_risk" ? "HIGH RISK" : "elevated";
  return `- Training monotony ${monotonyStr}${strainStr} — ${zoneLabel}. Vary intensity and protect a true easy/rest day.`;
}

/** Lowest-value display metrics — one terse optional line, only when present. */
function formatObjectiveLoadLine(lg: TrainingLoadOverview): string | null {
  const objective: string[] = [];
  if (lg.hrTss != null) {
    const hrZoneStr = lg.hrZone ? ` (${lg.hrZone.toUpperCase()})` : "";
    objective.push(`hrTSS ${Math.round(lg.hrTss)}${hrZoneStr}`);
  }
  if (lg.tss != null) objective.push(`power TSS ${Math.round(lg.tss)}`);
  if (objective.length === 0) return null;
  return `- Objective load today: ${objective.join(", ")}.`;
}

function formatLoadGovernor(lg: TrainingLoadOverview | undefined): string | null {
  if (!lg) return null;
  const gatingZone = lg.zone === "yellow" || lg.zone === "danger";
  // Form is "notable" outside the balanced band [-10, 5] computeRaceReadiness uses.
  const notableForm = lg.tsb != null && (lg.tsb < -10 || lg.tsb >= 5);
  const elevatedMonotony = lg.monotonyZone === "elevated" || lg.monotonyZone === "high_risk";
  const hasObjectiveLoad = lg.hrTss != null || lg.tss != null;

  if (
    lg.activeRestrictions.length === 0 &&
    !gatingZone &&
    !notableForm &&
    !elevatedMonotony &&
    !hasObjectiveLoad
  ) {
    return null;
  }

  const lines = ["LOAD GOVERNOR (auto-regulation — binding):"];
  pushBlock(lines, formatAcwrLine(lg));
  pushBlock(lines, formatFormLine(lg, notableForm || gatingZone));
  if (elevatedMonotony) lines.push(formatMonotonyLine(lg));
  if (lg.flaggedVectors.length > 0) {
    lines.push(`- Flagged tissue load: ${lg.flaggedVectors.map((v) => v.replaceAll("_", " ")).join(", ")}.`);
  }
  for (const restriction of lg.activeRestrictions) {
    lines.push(`- ${restriction.label}: ${restriction.rationale}`);
  }
  pushBlock(lines, formatObjectiveLoadLine(lg));
  lines.push(
    `- Some upcoming sessions may already be auto-adjusted by the governor (downshifted to a Recovery Run, or trimmed in volume); do not re-add intensity to those.`,
  );
  return lines.join("\n");
}

const BODY_SYSTEM_STATUS_LABELS: Record<BodySystemLoadStatus, string> = {
  insufficient_data: "no usual week yet",
  minimal: "minimal",
  new: "NEW LOAD",
  low: "below usual",
  normal: "normal",
  high: "HIGH",
  very_high: "VERY HIGH",
};

// What spares each system, from the same profiles the split is built on. Named
// per system because the other systems are not interchangeable: easing leg load
// by adding running would still load the legs (a run is half a minute of leg
// work per minute).
const BODY_SYSTEM_EASING: Record<BodySystem, string> = {
  aerobic: "keep extra sessions short and easy, and favour strength or mobility over more conditioning",
  running_impact: "move some running to the bike, rower or SkiErg, which carry no impact",
  leg_muscle: "go easy on sleds, lunges, heavy squats, wall balls and hills; favour upper-body work, the SkiErg or easy flat running",
  upper_pull: "go easy on rows, pull-ups, the SkiErg and sled pulls; favour leg or pressing work, running or the bike",
};

function formatBodySystemLine(s: BodySystemLoadSummary): string {
  const label = BODY_SYSTEM_META[s.system].label;
  const status = BODY_SYSTEM_STATUS_LABELS[s.status];
  let line: string;
  if (s.status === "new") {
    line = `${label}: ${s.current} this week vs almost none in the previous four weeks — ${status}`;
  } else if (s.baseline == null || s.ratio == null) {
    line = `${label}: ${s.current} this week — ${status}`;
  } else {
    line = `${label}: ${s.current} this week vs usual ${s.baseline} (${s.ratio.toFixed(2)}×) — ${status}`;
  }
  if (s.sixWeekHigh && s.previousPeak != null) {
    line += `; SIX-WEEK HIGH (previous peak ${s.previousPeak})`;
  }
  return `- ${line}.`;
}

/**
 * Load by body system — but only when a system stands out (above its usual
 * week, new, or at a six-week high); a calm split says nothing the governor
 * block has not. Advisory rather than binding like the governor: it says where
 * this week's load landed, so the coach steers the NEXT sessions away from the
 * system that is carrying it. Every string here is a constant or a number —
 * no athlete text reaches this block.
 */
function formatBodySystemLoad(bsl: BodySystemLoadOverview | undefined): string | null {
  if (!bsl) return null;
  const divergence = describeBodySystemDivergence(bsl);
  if (!divergence) return null;
  const easing = bsl.systems
    .filter(isNotableBodySystem)
    .map((s) => `${BODY_SYSTEM_META[s.system].noun}: ${BODY_SYSTEM_EASING[s.system]}`);
  const lines = [
    "LOAD BY BODY SYSTEM (session RPE × minutes, split by what each session trained; each system against its own usual week, the mean of the four weeks before this one):",
    ...bsl.systems.map(formatBodySystemLine),
    `- Summary: ${divergence}`,
    `- The single overall load number hides this split. When adjusting upcoming sessions, do not add load to a flagged system this week — ${easing.join("; ")}. Never compare one system's number with another's; each is on its own scale.`,
  ];
  if (bsl.estimatedSessions > 0) {
    lines.push(
      `- ${bsl.estimatedSessions} of ${bsl.sessionCount} sessions in the last six weeks had no logged RPE or duration, so their load was estimated.`,
    );
  }
  return lines.join("\n");
}

/**
 * Training decision-engine state. A SOFT gate that complements the load
 * governor: when intensity is not permitted, bias toward the allowed workout
 * types regardless of other signals.
 */
function formatDecisionTree(decisionTree: CoachingInsights["decisionTree"]): string | null {
  if (!decisionTree) return null;
  const phase = decisionTree.currentPhase.replaceAll("_", " ");
  const intensity = decisionTree.intensityPermitted
    ? "intensity permitted"
    : "intensity NOT permitted (hold back hard efforts)";
  const lines = [`TRAINING STATE: ${phase.toUpperCase()} phase — ${intensity}.`];
  if (decisionTree.allowedWorkoutTypes.length > 0) {
    lines.push(
      `- Allowed session types: ${decisionTree.allowedWorkoutTypes.map((t) => t.replaceAll("_", " ")).join(", ")}.`,
    );
  }
  if (decisionTree.rationaleCodes.length > 0) {
    lines.push(`- Why: ${decisionTree.rationaleCodes.map((c) => c.replaceAll("_", " ")).join(", ")}.`);
  }
  return lines.join("\n");
}

/** Deterministic race-day readiness (taper guidance only — never inflate volume). */
function formatRaceReadiness(readiness: CoachingInsights["raceReadiness"]): string | null {
  if (!readiness || readiness.status === "insufficient_data") return null;
  let tsbStr = "";
  if (readiness.tsb != null) {
    const sign = readiness.tsb >= 0 ? "+" : "";
    tsbStr = ` (TSB ${sign}${readiness.tsb})`;
  }
  return `RACE READINESS: ${readiness.status.replaceAll("_", " ").toUpperCase()}${tsbStr} — ${readiness.guidance}`;
}

function formatPersonalRecords(insights: CoachingInsights): string | null {
  if (!insights.personalRecords || insights.personalRecords.length === 0) return null;
  // `pr.exercise` falls back to the athlete's own free-text `customLabel`
  // (exercise_sets.customLabel, editable via the custom-exercise UI) when the
  // set isn't from the canonical catalog — same <user_input>-breakout risk as
  // every other athlete-authored field in this file (see formatAthleteGoal).
  const entries = insights.personalRecords.map((pr) => `${sanitizeUserInput(pr.exercise)} ${pr.display}`);
  let line = `PERSONAL RECORDS (bests of the last 10 weeks, with the all-time one where that is better): ${entries.join("; ")}.`;
  if (insights.prsThisWeek && insights.prsThisWeek > 0) {
    line += ` ${insights.prsThisWeek} new best${insights.prsThisWeek === 1 ? "" : "s"} this week — acknowledge it.`;
  }
  line += ` Anchor progressive overload on the estimated 1RM (e1RM) where shown.`;
  return line;
}

function formatCompliance(compliance: CoachingInsights["compliance"]): string | null {
  // Only worth surfacing when adherence is meaningfully off-target; near-100%
  // compliance needs no coaching note.
  if (!compliance || compliance.avgPct >= 85) return null;
  return `PLAN COMPLIANCE: ${compliance.avgPct}% adherence to the ${compliance.dueSessions} planned sessions due in the last ${compliance.windowDays} days, a session not done counting 0% — the prescription may be mis-calibrated (too hard/long). Prefer right-sizing sessions over adding volume.`;
}

function formatCoverageGaps(insights: CoachingInsights): string | null {
  const parts: string[] = [];
  const render = (
    items: Array<{ label: string; daysSince: number | null }> | undefined,
  ): string | null => {
    if (!items || items.length === 0) return null;
    return items
      .map((i) => {
        const daysStr = i.daysSince === null ? "never" : `${i.daysSince}d`;
        return `${i.label} (${daysStr})`;
      })
      .join(", ");
  };
  const patterns = render(insights.neglectedPatterns);
  const muscles = render(insights.neglectedMuscles);
  if (patterns) parts.push(`movement patterns: ${patterns}`);
  if (muscles) parts.push(`muscle groups: ${muscles}`);
  if (parts.length === 0) return null;
  return `COVERAGE GAPS (general balance — ${parts.join("; ")}). Distinct from station gaps; address for balanced development, especially for non-Hyrox goals.`;
}

function formatPlanPhase(planPhase: CoachingInsights["planPhase"]): string | null {
  if (!planPhase) return null;
  const p = planPhase;
  const remaining =
    p.remainingPhases.length > 0
      ? ` Remaining phases: ${p.remainingPhases.map((phase) => phase.toUpperCase()).join(" → ")}.`
      : "";
  return `PLAN PHASE: Week ${p.currentWeek} of ${p.totalWeeks} (${p.phaseLabel.toUpperCase()} phase, ${p.progressPct}% complete). Coach according to ${p.phaseLabel} phase guidelines.${remaining}`;
}

/** Cap on the progression lines: they are one per exercise, and an athlete can name any number. */
const MAX_PROGRESSION_FLAGS = 40;

function formatProgressionFlags(flags: CoachingInsights["progressionFlags"]): string | null {
  if (flags.length === 0) return null;
  // Trends first: an exercise done once has none, and it is what fills the list
  // for an athlete who names many exercises of their own.
  const trends = flags.filter((f) => f.flag !== "new");
  const shown = [...trends, ...flags.filter((f) => f.flag === "new")].slice(0, MAX_PROGRESSION_FLAGS);
  // The exercise can be the athlete's own label, so it is sanitized like every
  // other text of theirs in this file.
  const flagLines = shown.map(
    (f) => `${sanitizeUserInput(f.exercise)}: ${f.flag.toUpperCase()} — ${f.detail}`,
  );
  return `PROGRESSION:\n${flagLines.join("\n")}`;
}

function formatWeeklyVolume(weeklyVolume: CoachingInsights["weeklyVolume"]): string | null {
  if (!weeklyVolume) return null;
  const v = weeklyVolume;
  return `WEEKLY VOLUME: ${v.thisWeekCompleted}/${v.goal} goal this week (last week: ${v.lastWeekCompleted}/${v.goal}). Trend: ${v.trend}.`;
}

function formatAthleteGoal(planGoal: string | undefined): string | null {
  if (!planGoal) return null;
  return `ATHLETE'S GOAL: "${sanitizeUserInput(planGoal)}"`;
}

/**
 * Assemble the full COACHING ANALYSIS block from the pre-computed insights.
 * Every sub-block self-suppresses when its signal is unremarkable.
 */
const SKIP_REASON_PROMPT_LABELS: Record<string, string> = {
  ill: "ill",
  injured: "injured",
  schedule: "schedule conflict",
  low_energy: "low energy",
};

/**
 * The skips the athlete explained, and what to do with the two medical ones.
 * Self-suppresses when nothing was volunteered — a reasonless skip carries no
 * coaching signal and is not re-litigated here.
 */
function formatRecentSkips(recentSkips: CoachingInsights["recentSkips"]): string {
  if (!recentSkips || recentSkips.length === 0) return "";
  const items = recentSkips
    // s.focus is free-text plan_days.focus (athlete-editable) — sanitize before
    // it reaches the LLM prompt, same as every other user-authored field here.
    .map(
      (s) =>
        `${weekdayDate(s.date)} ${sanitizeUserInput(s.focus)} (${SKIP_REASON_PROMPT_LABELS[s.reason] ?? s.reason})`,
    )
    .join("; ");
  return `RECENT SKIPS (athlete-stated reasons): ${items}. Treat ill/injured skips as recovery signals to program around — not as compliance failures to nudge about.`;
}

type RecentMiss = NonNullable<CoachingInsights["recentMisses"]>[number];

/** A missed session's description is plan text: enough of it to say what was lost, no more. */
const MISSED_SESSION_TEXT_MAX = 240;
/** This many misses inside a week and the next session is a return, not a continuation. */
const REENTRY_MISSES = 2;
const REENTRY_WINDOW_DAYS = 7;

/** Where a miss stands: let go, still the athlete's to move, or simply gone. */
function missState(miss: RecentMiss): string {
  if (miss.decision === "let_go") return "let go";
  return miss.movable ? "no decision yet, the athlete can still move it" : "not made up, too old to move";
}

function formatMiss(miss: RecentMiss): string {
  const ago = miss.daysAgo === undefined ? "" : ` (${dayOffsetLabel(-miss.daysAgo)})`;
  // Plan text is athlete-editable, like the focus: sanitize both before they reach the model.
  const was = miss.mainWorkout?.replaceAll(/\s+/g, " ").trim().slice(0, MISSED_SESSION_TEXT_MAX);
  const what = was ? ` It was: ${sanitizeUserInput(was)}` : "";
  return `- ${weekdayDate(miss.date)}${ago}: ${sanitizeUserInput(miss.focus)} (${miss.priority}, ${missState(miss)}).${what}`;
}

/**
 * How the coach answers a missed session. It used to be told only what not to
 * do ("don't add it back", "don't make up the volume"), so a miss changed
 * nothing in what it wrote next. These are the moves a coach does make: repeat
 * the step, never cram, give a lost key session a smaller home, ease back in.
 */
const MISSED_SESSION_RULES = [
  "Never cram: do not put a missed session back as a session, and do not pile its work onto another day.",
  "The next session of the same kind repeats the missed step instead of progressing past it (the same long-run distance, the same intervals at the same pace). Lift loads are already held at the missed step by the plan itself (its \"Auto-progression\" notes): leave those loads as they are.",
  "A missed KEY session that is let go or too old to move: when nothing of its kind is left in that week, ONE nearby supporting or optional session may become a shorter version of it (about two-thirds of its main set), replacing that session's work, never adding to it. Only where the load governor, the training state and the plan phase allow hard work, and never the day before or after another key session.",
  "A missed session the athlete can still move is theirs to place: change nothing on its account.",
] as const;

/**
 * Missed key and supporting sessions of the last two weeks: what each was,
 * what the athlete decided about it, and how to coach around them.
 */
function formatRecentMisses(recentMisses: CoachingInsights["recentMisses"]): string {
  if (!recentMisses || recentMisses.length === 0) return "";
  const thisWeek = recentMisses.filter(
    (miss) => miss.daysAgo !== undefined && miss.daysAgo <= REENTRY_WINDOW_DAYS,
  ).length;
  const reentry =
    thisWeek >= REENTRY_MISSES
      ? [
          `${thisWeek} sessions were missed in the last ${REENTRY_WINDOW_DAYS} days: the next session is a return to training. Keep it as planned or lighter, and do not raise its load or intensity.`,
        ]
      : [];
  return [
    "RECENT MISSED SESSIONS (newest first):",
    ...recentMisses.map(formatMiss),
    "How to coach around a missed session:",
    ...[...MISSED_SESSION_RULES, ...reentry].map((rule) => `- ${rule}`),
  ].join("\n");
}

export function formatCoachingAnalysis(insights: CoachingInsights, planGoal?: string): string {
  const lines: string[] = [
    `--- COACHING ANALYSIS ---`,
    formatRpeTrend(insights),
    formatStationGaps(insights.stationGaps),
  ];

  pushBlock(lines, formatRecentSkips(insights.recentSkips));
  pushBlock(lines, formatRecentMisses(insights.recentMisses));

  pushBlock(lines, formatLoadGovernor(insights.loadGovernor));
  pushBlock(lines, formatBodySystemLoad(insights.bodySystemLoad));
  pushBlock(lines, formatDecisionTree(insights.decisionTree));
  pushBlock(lines, formatRaceReadiness(insights.raceReadiness));
  pushBlock(lines, formatPlanPhase(insights.planPhase));
  pushBlock(lines, formatProgressionFlags(insights.progressionFlags));
  pushBlock(lines, formatPersonalRecords(insights));
  pushBlock(lines, formatWeeklyVolume(insights.weeklyVolume));
  pushBlock(lines, formatCompliance(insights.compliance));
  pushBlock(lines, formatCoverageGaps(insights));
  pushBlock(lines, formatAthleteGoal(planGoal));

  lines.push(`--- END COACHING ANALYSIS ---`);
  return lines.join("\n");
}
