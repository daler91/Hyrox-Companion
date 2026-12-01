import { useQuery } from "@tanstack/react-query";
import { format, subDays } from "date-fns";
import {
  BarChart3,
  CalendarCheck,
  Download,
  FileJson,
  FileSpreadsheet,
  Gauge,
  HeartPulse,
  Loader2,
  PieChart,
  Sparkles,
  Target,
  Timer,
  Trophy,
  UtensilsCrossed,
} from "lucide-react";
import { Suspense, useMemo, useState } from "react";
import { Link } from "wouter";

import { TrainingOverviewTab } from "@/components/analytics/TrainingOverviewTab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PageContainer } from "@/components/ui/PageContainer";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { useUrlQueryState } from "@/hooks/useUrlQueryState";
import { type AnalyticsExportFormat, api, QUERY_KEYS } from "@/lib/api";
import { featureFlags } from "@/lib/featureFlags";
import { lazyWithReload } from "@/lib/lazyWithReload";

// Lazy-loaded: only the "overview" tab (below) is visible on first paint, and
// Radix unmounts inactive TabsContent, so these chunks (several pull in
// recharts and/or react-markdown+rehype-sanitize) only download when a user
// actually clicks that tab instead of bundling into every Analytics visit.
// lazyWithReload rather than React.lazy, as for the routes in App.tsx: a tab
// chunk a deploy removed reloads the page onto the current build instead of
// failing until a manual reload (CL3, CODEBASE_ANALYSIS_2026-10-03).
const CategoryBreakdownTab = lazyWithReload(() =>
  import("@/components/analytics/CategoryBreakdownTab").then((m) => ({
    default: m.CategoryBreakdownTab,
  })),
);
const SessionGradesTab = lazyWithReload(() =>
  import("@/components/analytics/SessionGradesTab").then((m) => ({
    default: m.SessionGradesTab,
  })),
);
const CoachInsightsTab = lazyWithReload(() =>
  import("@/components/analytics/CoachInsightsTab").then((m) => ({
    default: m.CoachInsightsTab,
  })),
);
const RacePredictorTab = lazyWithReload(() =>
  import("@/components/analytics/RacePredictorTab").then((m) => ({
    default: m.RacePredictorTab,
  })),
);
// Progress (records + exercise progression) was the last eager non-default
// tab: it kept PersonalRecordsTab, ExerciseProgressionTab and
// ExerciseProgressionCharts (~30 kB of source) in the Analytics route chunk
// for every visit, though the page opens on Overview.
const ProgressTab = lazyWithReload(() =>
  import("@/components/analytics/ProgressTab").then((m) => ({ default: m.ProgressTab })),
);
const MafTrendTab = lazyWithReload(() =>
  import("@/components/analytics/MafTrendTab").then((m) => ({ default: m.MafTrendTab })),
);
const FuellingTab = lazyWithReload(() =>
  import("@/components/analytics/FuellingTab").then((m) => ({ default: m.FuellingTab })),
);

type DateRange = "30" | "90" | "180" | "365" | "all";

const DATE_RANGES: readonly DateRange[] = ["30", "90", "180", "365", "all"];

// Literal classes (not interpolated) so Tailwind's JIT keeps them. Six tabs fit
// one row; with the optional tabs (MAF trend, Fuelling) a single row squeezes
// the labels until their icons collapse, so seven or eight wrap to two rows of four.
const SM_GRID_COLS: Record<number, string> = {
  6: "sm:grid-cols-6",
  7: "sm:grid-cols-4",
  8: "sm:grid-cols-4",
};

function getExportFilename(response: Response, exportFormat: AnalyticsExportFormat) {
  const contentDisposition = response.headers.get("Content-Disposition");
  const filenameMatch = contentDisposition?.match(/filename="?([^";]+)"?/i);
  return filenameMatch?.[1] ?? `hyrox-training-data.${exportFormat}`;
}

export default function Analytics() {
  useDocumentTitle("Analytics");
  const { toast } = useToast();
  const { user } = useAuth();
  const isMaf = user?.trainingStyleId === "maf_method";
  const showFuelling = featureFlags.nutritionEnabled;
  // 6 base tabs + each optional tab. On mobile the tabs flow in a 2-col grid, so
  // the last tab is alone (and looks unbalanced) when the total is odd: it then
  // spans both columns.
  const tabCount = 6 + (isMaf ? 1 : 0) + (showFuelling ? 1 : 0);
  let lastTab = "predictor";
  if (showFuelling) lastTab = "fuelling";
  else if (isMaf) lastTab = "maf";
  const lastTabSpan = (tab: string) => `${tab === lastTab && tabCount % 2 === 1 ? "col-span-2" : ""} sm:col-span-1`;
  const [dateRange, setDateRange] = useUrlQueryState<DateRange>("range", "90", DATE_RANGES);
  const [exportingFormat, setExportingFormat] = useState<AnalyticsExportFormat | null>(null);
  const isExporting = exportingFormat !== null;

  const dateParams = useMemo(() => {
    if (dateRange === "all") return "";
    // `subDays(today, N)` … today inclusive is N+1 days, so "Last 90 days"
    // fetched 91 (audit L10). N-1 makes the window exactly N days, and `to`
    // closes the top end rather than leaving it open — which also gives the
    // weekly rollup a real range to zero-fill rest weeks against (H7/M10).
    const today = new Date();
    const from = format(subDays(today, Number(dateRange) - 1), "yyyy-MM-dd");
    const to = format(today, "yyyy-MM-dd");
    return `?from=${from}&to=${to}`;
  }, [dateRange]);

  const { data: preferences } = useQuery<{ weeklyGoal?: number }>({
    queryKey: QUERY_KEYS.preferences,
  });

  const handleExport = async (exportFormat: AnalyticsExportFormat) => {
    setExportingFormat(exportFormat);
    try {
      const response = await api.analytics.exportData(exportFormat);
      const blob = await response.blob();
      const downloadUrl = globalThis.URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = downloadUrl;
      link.download = getExportFilename(response, exportFormat);
      document.body.append(link);
      link.click();
      link.remove();
      globalThis.URL.revokeObjectURL(downloadUrl);
    } catch {
      toast({
        title: "Export failed",
        description: "Could not download your training data. Please try again.",
        variant: "destructive",
      });
    } finally {
      setExportingFormat(null);
    }
  };

  return (
    <PageContainer size="default" className="space-y-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold" data-testid="text-analytics-title">
            Analytics
          </h1>
          <p className="text-muted-foreground">
            Training overview, progression, and personal records
          </p>
          {preferences?.weeklyGoal ? (
            <Badge variant="outline" className="mt-2 gap-1.5" data-testid="badge-weekly-goal">
              <Target className="h-3 w-3" aria-hidden="true" />
              Weekly goal: {preferences.weeklyGoal} workout{preferences.weeklyGoal === 1 ? "" : "s"}
            </Badge>
          ) : null}
        </div>

        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          {/* A link rather than a tab: the review is scoped to one Monday-Sunday
              week while this page is scoped to the range picker beside it, and a
              fixed-window surface living inside a variable-window page is how you
              get "why do these two numbers disagree". */}
          <Button variant="outline" asChild data-testid="link-weekly-review">
            <Link href="/review">
              <CalendarCheck className="h-4 w-4 mr-2" aria-hidden="true" />
              Weekly review
            </Link>
          </Button>

          <Select value={dateRange} onValueChange={(value) => setDateRange(value as DateRange)}>
            <SelectTrigger
              className="order-last col-span-2 w-full sm:order-none sm:col-span-1 sm:w-36"
              data-testid="select-date-range"
              aria-label="Analytics date range"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="30">Last 30 days</SelectItem>
              <SelectItem value="90">Last 90 days</SelectItem>
              <SelectItem value="180">Last 6 months</SelectItem>
              <SelectItem value="365">Last year</SelectItem>
              <SelectItem value="all">All time</SelectItem>
            </SelectContent>
          </Select>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                data-testid="button-analytics-export"
                disabled={isExporting}
              >
                {isExporting ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="h-4 w-4 mr-2" aria-hidden="true" />
                )}
                {isExporting ? "Exporting..." : "Export"}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={() => handleExport("csv")}
                data-testid="button-export-analytics-csv"
                disabled={isExporting}
              >
                <FileSpreadsheet className="h-4 w-4 mr-2" aria-hidden="true" />
                Export as CSV
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => handleExport("json")}
                data-testid="button-export-analytics-json"
                disabled={isExporting}
              >
                <FileJson className="h-4 w-4 mr-2" aria-hidden="true" />
                Export as JSON
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <Tabs defaultValue="overview" className="w-full">
        <TabsList
          className={`mb-6 grid h-auto w-full grid-cols-2 gap-1 sm:gap-0 ${SM_GRID_COLS[tabCount]}`}
        >
          <TabsTrigger value="overview" data-testid="tab-overview">
            <BarChart3 className="h-4 w-4 mr-2" aria-hidden="true" />
            Overview
          </TabsTrigger>
          <TabsTrigger value="breakdown" data-testid="tab-breakdown">
            <PieChart className="h-4 w-4 mr-2" aria-hidden="true" />
            Breakdown
          </TabsTrigger>
          <TabsTrigger value="progress" data-testid="tab-progress">
            <Trophy className="h-4 w-4 mr-2" aria-hidden="true" />
            PRs &amp; Trends
          </TabsTrigger>
          <TabsTrigger value="sessions" data-testid="tab-session-grades">
            <Gauge className="h-4 w-4 mr-2" aria-hidden="true" />
            Session Quality
          </TabsTrigger>
          <TabsTrigger value="insights" data-testid="tab-coach-insights">
            <Sparkles className="h-4 w-4 mr-2" aria-hidden="true" />
            Coach Insights
          </TabsTrigger>
          <TabsTrigger value="predictor" className={lastTabSpan("predictor")} data-testid="tab-race-predictor">
            <Timer className="h-4 w-4 mr-2" aria-hidden="true" />
            Race Predictor
          </TabsTrigger>
          {isMaf ? (
            <TabsTrigger value="maf" className={lastTabSpan("maf")} data-testid="tab-maf-trend">
              <HeartPulse className="h-4 w-4 mr-2" aria-hidden="true" />
              MAF Trend
            </TabsTrigger>
          ) : null}
          {showFuelling ? (
            <TabsTrigger value="fuelling" className={lastTabSpan("fuelling")} data-testid="tab-fuelling">
              <UtensilsCrossed className="h-4 w-4 mr-2" aria-hidden="true" />
              Fuelling
            </TabsTrigger>
          ) : null}
        </TabsList>

        <TabsContent value="overview" className="space-y-6">
          <TrainingOverviewTab
            dateParams={dateParams}
            range={dateRange}
            weeklyGoal={preferences?.weeklyGoal}
          />
        </TabsContent>

        <TabsContent value="breakdown" className="space-y-6">
          <Suspense fallback={<LoadingSpinner className="w-full py-12" />}>
            <CategoryBreakdownTab dateParams={dateParams} />
          </Suspense>
        </TabsContent>

        <TabsContent value="progress" className="space-y-6">
          <Suspense fallback={<LoadingSpinner className="w-full py-12" />}>
            <ProgressTab dateParams={dateParams} />
          </Suspense>
        </TabsContent>

        <TabsContent value="sessions" className="space-y-6">
          <Suspense fallback={<LoadingSpinner className="w-full py-12" />}>
            <SessionGradesTab />
          </Suspense>
        </TabsContent>

        <TabsContent value="insights" className="space-y-6">
          <Suspense fallback={<LoadingSpinner className="w-full py-12" />}>
            <CoachInsightsTab />
          </Suspense>
        </TabsContent>

        <TabsContent value="predictor" className="space-y-6">
          <Suspense fallback={<LoadingSpinner className="w-full py-12" />}>
            <RacePredictorTab />
          </Suspense>
        </TabsContent>

        {isMaf ? (
          <TabsContent value="maf" className="space-y-6">
            <Suspense fallback={<LoadingSpinner className="w-full py-12" />}>
              <MafTrendTab />
            </Suspense>
          </TabsContent>
        ) : null}

        {showFuelling ? (
          <TabsContent value="fuelling" className="space-y-6">
            <Suspense fallback={<LoadingSpinner className="w-full py-12" />}>
              <FuellingTab dateParams={dateParams} />
            </Suspense>
          </TabsContent>
        ) : null}
      </Tabs>
    </PageContainer>
  );
}
