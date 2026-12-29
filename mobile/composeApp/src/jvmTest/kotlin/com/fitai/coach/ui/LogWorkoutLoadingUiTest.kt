package com.fitai.coach.ui

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.runDesktopComposeUiTest
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import com.fitai.coach.core.auth.AuthState
import com.fitai.coach.core.data.EncodedImage
import com.fitai.coach.ui.log.LogStep
import com.fitai.coach.ui.log.LogWorkoutScreen
import com.fitai.coach.ui.log.LogWorkoutViewModel
import com.fitai.coach.ui.session.LocalUserSession
import com.fitai.coach.ui.theme.FitaiTheme
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

private const val CONTINUE = "Continue to exercises"
private const val WAIT_MS = 10_000L

/** The log screen while it still reads the date and the unsaved draft: held there until the test lets the date through. */
@OptIn(ExperimentalTestApi::class)
class LogWorkoutLoadingUiTest {
    private val date = CompletableDeferred<String>()

    private fun api() = FakeApi().apply {
        establishedAccount()
        for (path in listOf("parse-workout-structure", "parse-workout-structure-from-image")) {
            on("POST", "/api/v1/$path", """{"exercises":[],"structureBlocks":[],"warnings":[]}""")
        }
    }

    @Test
    fun theFormWaitsForTheDraftSoNothingTypedIsLost() = AppHarness(FakeAuth(AuthState.SignedIn("u1")), api()).use { app ->
        val session = runBlocking { app.sessions.session.filterNotNull().first() }
        runDesktopComposeUiTest {
            setContent {
                CompositionLocalProvider(LocalViewModelStoreOwner provides app, LocalUserSession provides session) {
                    FitaiTheme { LogWorkoutScreen(onSaved = {}, dateIn = { date.await() }) }
                }
            }
            awaitNode(screenTitle("Log Workout"))
            assertTrue(onAllNodes(hasText(CONTINUE)).fetchSemanticsNodes().isEmpty(), "The form was there before its draft")

            date.complete(FakeApi.today)
            awaitNode(hasText(CONTINUE))
            onNode(hasSetTextAction() and hasContentDescription("Description")).performTextInput("45 min bench and rows")
            onNode(hasText(CONTINUE) and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasText("Your description: 45 min bench and rows"))
        }
    }

    @Test
    fun aPhotoHandedOverWhileItLoadsStaysOnTheNextStep() {
        appTest(FakeAuth(AuthState.SignedIn("u1")), api()) { app ->
            awaitNode(screenTitle("Training"))
            val vm = LogWorkoutViewModel(checkNotNull(app.sessions.session.value)) { date.await() }
            vm.parsePhoto(EncodedImage("cGhvdG8="))
            assertEquals(LogStep.Confirm, vm.state.value.step)

            date.complete(FakeApi.today)
            waitUntil(timeoutMillis = WAIT_MS) { vm.state.value.loaded }
            assertEquals(LogStep.Confirm, vm.state.value.step)
        }
    }
}
