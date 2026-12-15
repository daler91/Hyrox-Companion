package com.fitai.coach.ui.analytics

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.fitai.coach.core.api.generated.GetMafTestsResponse
import com.fitai.coach.core.data.MafTestRepository
import com.fitai.coach.ui.components.ErrorState
import com.fitai.coach.ui.components.LoadingState
import com.fitai.coach.ui.session.LocalUserSession
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

data class MafTrendState(val tests: GetMafTestsResponse? = null, val loading: Boolean = true, val failed: Boolean = false)

/** The MAF tests, shown from the device at once and refreshed (MafTrendTab). */
@Suppress("TooGenericExceptionCaught")
class MafTrendViewModel(private val mafTests: MafTestRepository) : ViewModel() {
    private val status = MutableStateFlow(Status(loading = true))

    val state: StateFlow<MafTrendState> = combine(mafTests.tests, status) { tests, st ->
        // A failed fetch is not "no tests yet": with nothing on the device it shows as an error.
        MafTrendState(tests, loading = tests == null && st.loading, failed = tests == null && st.failed)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_TIMEOUT_MS), MafTrendState())

    init {
        retry()
    }

    fun retry() {
        status.value = Status(loading = true)
        viewModelScope.launch {
            val ok = try {
                mafTests.refresh()
                true
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            }
            status.value = Status(failed = !ok)
        }
    }

    private data class Status(val loading: Boolean = false, val failed: Boolean = false)

    private companion object {
        const val STOP_TIMEOUT_MS = 5_000L
    }
}

/** MAF ceiling compliance and pace across tagged MAF tests, with the test history. */
@Composable
fun MafTrendPanel(timeZone: String?, distanceUnit: String?) {
    val session = LocalUserSession.current
    val vm = viewModel(key = "maf-trend-${session.userId}") { MafTrendViewModel(session.mafTests) }
    val state by vm.state.collectAsStateWithLifecycle()
    val tests = state.tests
    when {
        state.failed -> ErrorState("Couldn't load your MAF tests", onRetry = vm::retry)
        tests == null -> LoadingState(Modifier.fillMaxWidth())
        else -> MafTrend(tests, timeZone, distanceUnit)
    }
}
