package com.fitai.coach.ui

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.InternalComposeUiApi
import androidx.compose.ui.LocalSystemTheme
import androidx.compose.ui.SystemTheme
import androidx.compose.ui.graphics.toAwtImage
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.DesktopComposeUiTest
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.runDesktopComposeUiTest
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.Density
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import com.fitai.coach.core.auth.AuthState
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.LocalDate
import java.time.ZoneOffset
import javax.imageio.ImageIO
import kotlin.test.Test
import kotlin.time.Duration.Companion.minutes

/**
 * Draws the app's main screens to PNG files, over a real server's data, to
 * compare with the web app at phone width. It only runs when asked:
 *
 *     FITAI_GALLERY_UPSTREAM=http://localhost:5000 ./gradlew :composeApp:jvmTest --rerun --tests '*LayoutGalleryTest*'
 *
 * (`--rerun` because Gradle can't see the server's data change, and would
 * call a second run up to date.)
 *
 * The server is a local one with ALLOW_DEV_AUTH_BYPASS=true (the Cypress
 * workflow starts one the same way), so it answers as its dev user, seeded by
 * script/mobile-gallery/seed.sh. The images land in composeApp/build/gallery
 * (FITAI_GALLERY_OUT moves them), 391 x 868 dp at 2x: a mid-size phone. The
 * theme is dark unless FITAI_GALLERY_THEME=light. mobile/README.md has the steps.
 */
@OptIn(ExperimentalTestApi::class, InternalComposeUiApi::class)
class LayoutGalleryTest {
    @Test
    fun drawsTheMainScreensOverALocalServersData() {
        val upstream = System.getenv("FITAI_GALLERY_UPSTREAM")?.takeIf { it.isNotBlank() } ?: return
        val out = File(System.getenv("FITAI_GALLERY_OUT") ?: "build/gallery").apply { mkdirs() }
        val theme = if (System.getenv("FITAI_GALLERY_THEME") == "light") SystemTheme.Light else SystemTheme.Dark
        val api = FakeApi(upstream).apply { privacyAcknowledged() }
        AppHarness(FakeAuth(AuthState.SignedIn("dev-user")), api).use { app ->
            runDesktopComposeUiTest(WIDTH_DP * SCALE, HEIGHT_DP * SCALE, testTimeout = TEST_TIMEOUT) {
                setContent {
                    CompositionLocalProvider(
                        LocalViewModelStoreOwner provides app,
                        LocalDensity provides Density(SCALE.toFloat()),
                        LocalSystemTheme provides theme,
                    ) { App() }
                }
                val gallery = Gallery(this, out, todaysSession(upstream))
                // A step that never shows still leaves a picture of what did.
                runCatching { gallery.draw() }.onFailure { gallery.shot("stuck") }.getOrThrow()
            }
        }
    }

    /** What the server at [upstream] calls today's planned session; null on a day with none. */
    private fun todaysSession(upstream: String): String? = runCatching {
        val request = HttpRequest.newBuilder(URI.create("$upstream/api/v1/timeline")).header("Authorization", "Bearer gallery").build()
        val timeline = HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofString()).body()
        val today = LocalDate.now(ZoneOffset.UTC).toString()
        Json.parseToJsonElement(timeline).jsonArray.map { it.jsonObject }
            .firstOrNull { it["date"]?.jsonPrimitive?.content == today && it["status"]?.jsonPrimitive?.content == "planned" }
            ?.get("focus")?.jsonPrimitive?.content
    }.getOrNull()

    private class Gallery(private val ui: DesktopComposeUiTest, private val out: File, private val todaysSession: String?) {
        fun draw() {
            ui.awaitNode(hasText("Training"))
            settle()
            top()
            // The day's name alone would stop at the week card's "Running Yesterday" chip.
            scrollTo(hasText(MISSED_PROMPT))
            shot("timeline")
            missedSession()
            todaysSession()
            notes()
            scrollTo(hasText(RUN_NOTES, substring = true))
            shot("timeline-recording")

            scrollTo(hasText(PLANNED_SESSION))
            shot("timeline-planned")
            tap(hasText(PLANNED_SESSION))
            ui.awaitNode(hasText("Fuel for this session"))
            shot("sheet-1")
            runCatching { ui.onAllNodes(hasText("Edit workout")).onFirst().performScrollTo() }
            shot("sheet-2")
            tap(hasContentDescription("Close"))

            tap(hasText(RUN_NOTES, substring = true))
            ui.awaitNode(hasText("Ask coach"))
            pages("workout-detail", count = 4)
            backFromWorkout()
            strengthWorkout()

            tap(hasContentDescription("open AI Coach"))
            ui.awaitNode(hasContentDescription("close coach panel"))
            shot("coach")
            tap(hasContentDescription("close coach panel"))

            tap(hasContentDescription("Settings"))
            ui.awaitNode(hasText("Weight unit"))
            shot("settings")

            tap(hasContentDescription("Log Workout"))
            ui.awaitNode(hasText("Continue to exercises"))
            pages("log", count = 2)

            tap(hasContentDescription("Nutrition"))
            ui.awaitNode(screenTitle("Nutrition"))
            pages("nutrition", count = 3)

            tap(hasContentDescription("Analytics"))
            ui.awaitNode(screenTitle("Analytics"))
            pages("analytics", count = 3)
            analyticsPages()
        }

        /** Each Analytics page after the first, from its cell in the grid at the top; then an exercise's progression. */
        private fun analyticsPages() {
            for ((page, count) in ANALYTICS_PAGES) {
                runCatching {
                    ui.onAllNodes(hasScrollAction()).onFirst().performScrollToIndex(0)
                    tap(hasText(page) and hasClickAction())
                    pages("analytics-${page.lowercase().replace(Regex("[^a-z]+"), "-")}", count)
                }
            }
            runCatching {
                ui.onAllNodes(hasScrollAction()).onFirst().performScrollToIndex(0)
                tap(hasText("PRs & Trends") and hasClickAction())
                tap(hasText("Progression") and hasClickAction())
                val exercise = hasContentDescription("Exercise to view progression", substring = true) and hasClickAction()
                scrollTo(exercise)
                shot("analytics-progression-empty")
                tap(exercise)
                tap(hasText(STRENGTH_EXERCISE) and hasClickAction())
                ui.onAllNodes(hasScrollAction()).onFirst().performScrollToIndex(1)
                pages("analytics-progression", count = 4)
            }
        }

        /** The controls and "This Week" above the first day, then the plan tools behind "more". */
        private fun top() = runCatching {
            ui.onAllNodes(hasScrollAction()).onFirst().performScrollToIndex(0)
            shot("timeline-top")
            tap(hasContentDescription("Plan tools"))
            shot("plan-tools")
            // A menu closes when something in it is picked: into picking sessions to delete, and straight out again.
            tap(hasText("Bulk delete") and hasClickAction())
            tap(hasContentDescription("Plan tools"))
            tap(hasText("Exit bulk delete") and hasClickAction())
        }

        /** Yesterday's missed session: its sheet, on the answer tapped on the card. */
        private fun missedSession() = runCatching {
            tap(hasText("Fold into another day") and hasClickAction())
            ui.awaitNode(hasText("Which day?"))
            pages("recovery", count = 2, inSheet = true)
            tap(hasText("Cancel") and hasClickAction())
        }

        /** Today's session: its sheet from top to bottom, then skipping it. */
        private fun todaysSession() = runCatching {
            // Its card, not the week card's line that names it.
            val session = hasText(requireNotNull(todaysSession) { "nothing is planned today" }) and hasClickAction()
            scrollTo(session)
            tap(session)
            ui.awaitNode(hasText("Complete workout"))
            pages("logsheet", count = 4, inSheet = true)
            tap(hasText("Skip") and hasClickAction())
            ui.awaitNode(hasText("Skip this workout?"))
            shot("skip")
            tap(hasText("Cancel") and hasClickAction())
        }

        /** A logged strength session with its exercises, from further back than the timeline first shows. */
        private fun strengthWorkout() = runCatching {
            val older = hasText("more past", substring = true) and hasClickAction()
            scrollTo(older)
            tap(older)
            val session = hasText(STRENGTH_SESSION) and hasClickAction()
            scrollTo(session)
            tap(session)
            ui.awaitNode(hasText("Ask coach"))
            pages("strength", count = 5)
            // One exercise open: its sets as a table, the fills beside last time and the next target.
            runCatching { ui.onAllNodes(hasScrollAction()).onFirst().performScrollToIndex(0) }
            val closedRow = hasContentDescription("Expand ", substring = true)
            scrollTo(closedRow)
            tap(closedRow)
            pages("strength-open", count = 2)
            // The session-details rows that open, opened.
            for (row in listOf("Fuelling", "Training plan")) {
                val header = hasText(row) and hasClickAction()
                scrollTo(header)
                runCatching { tap(header) }
            }
            shot("strength-rows")
            backFromWorkout()
        }

        /** The back arrow is at the top of the workout's page, which has scrolled away by its last picture. */
        private fun backFromWorkout() {
            runCatching { ui.onAllNodes(hasScrollAction()).onFirst().performScrollToIndex(0) }
            tap(hasContentDescription("back"))
        }

        /** "Training annotations": the form, then the notes there are. */
        private fun notes() = runCatching {
            scrollTo(hasContentDescription("Log a note for Today"))
            tap(hasContentDescription("Log a note for Today"))
            ui.awaitNode(hasText("Training annotations"))
            pages("notes", count = 2, inSheet = true)
            // The sheet has no button of its own to close it: its handle carries the action a screen reader uses.
            val handle = SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)
            ui.onAllNodes(handle).onLast().performSemanticsAction(SemanticsActions.Dismiss)
            settle()
        }

        /**
         * A long screen as [count] pictures, each most of a screen further down
         * than the last. [inSheet] pages the sheet that is open (the last
         * thing on screen that scrolls) and not the list behind it.
         */
        private fun pages(name: String, count: Int, inSheet: Boolean = false) {
            shot("$name-1")
            for (page in 2..count) {
                runCatching {
                    val scrolling = ui.onAllNodes(hasScrollAction())
                    (if (inSheet) scrolling.onLast() else scrolling.onFirst()).performTouchInput {
                        swipeUp(startY = bottom * SWIPE_FROM, endY = bottom * SWIPE_TO, durationMillis = SWIPE_MS)
                    }
                }
                shot("$name-$page")
            }
        }

        /** Lets the first fetches land and the list lay out before a picture is taken. */
        private fun settle() {
            Thread.sleep(SETTLE_MS)
            ui.waitForIdle()
        }

        fun shot(name: String) {
            settle()
            ImageIO.write(ui.captureToImage().toAwtImage(), "png", File(out, "app-$name.png"))
        }

        private fun tap(matcher: SemanticsMatcher) {
            ui.waitUntil(timeoutMillis = WAIT_MS) { ui.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty() }
            ui.onAllNodes(matcher).onFirst().performSemanticsAction(SemanticsActions.OnClick)
            settle()
        }

        private fun scrollTo(matcher: SemanticsMatcher) {
            ui.waitUntil(timeoutMillis = WAIT_MS) { ui.onAllNodes(hasScrollAction()).fetchSemanticsNodes().isNotEmpty() }
            runCatching { ui.onAllNodes(hasScrollAction()).onFirst().performScrollToNode(matcher) }
        }
    }

    private companion object {
        /** The Analytics pages after Overview, and how many screens of each to draw. */
        val ANALYTICS_PAGES = listOf(
            "Breakdown" to 11,
            "PRs & Trends" to 3,
            "Session Quality" to 3,
            "Coach Insights" to 2,
            "Race Predictor" to 3,
            "MAF Trend" to 3,
            "Fuelling" to 2,
        )

        /** An exercise the seeded strength sessions log, for its progression charts. */
        const val STRENGTH_EXERCISE = "Back Squat"

        const val WIDTH_DP = 391
        const val HEIGHT_DP = 868
        const val SCALE = 2
        const val SETTLE_MS = 1_500L

        // One page down: a slow drag over most of the screen, so nothing is flung past.
        const val SWIPE_FROM = 0.85f
        const val SWIPE_TO = 0.1f
        const val SWIPE_MS = 800L
        const val WAIT_MS = 30_000L

        /** Two dozen screens, each given time to settle: well past the minute a UI test gets by default. */
        val TEST_TIMEOUT = 10.minutes

        // What script/mobile-gallery/seed.sh puts there; without them the first screen is still drawn.
        const val MISSED_PROMPT = "Fit it back in, or let it go?"
        const val RUN_NOTES = "Morning Run"
        const val PLANNED_SESSION = "Threshold Run"
        const val STRENGTH_SESSION = "Strength + Stations"
    }
}
