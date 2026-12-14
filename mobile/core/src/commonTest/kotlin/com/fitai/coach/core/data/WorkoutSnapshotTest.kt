package com.fitai.coach.core.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals

private const val W1 = "/api/v1/workouts/w1"

/**
 * A workout is handed out whole. Its row and its sets are two tables written
 * together, and a screen that saw the row first would take the workout for
 * one with no sets: workout detail opens its description for those.
 */
class WorkoutSnapshotTest {
    private val server = FakeServer()
    private val db = testDatabaseStore().open("u1")
    private val sync = SyncEngine(db, server.api, now = { 0L }, newKey = { newIdempotencyKey() })
    private val workouts = WorkoutRepository(db, server.api, sync) { "live-key" }

    @AfterTest
    fun closeDatabase() = db.close()

    @Test
    fun aFetchedWorkoutIsNeverSeenWithoutItsSets() = runTest {
        server.on("GET", W1, 200, Samples.workout("w1", Samples.setRow("s1", 1), Samples.setRow("s2", 2)))
        val seen = mutableListOf<List<String>?>()
        val whole = CompletableDeferred<Unit>()
        backgroundScope.launch {
            workouts.workout("w1").collect { workout ->
                seen += workout?.exerciseSets?.map { it.id }
                if (workout?.exerciseSets?.size == 2) whole.complete(Unit)
            }
        }

        workouts.refresh("w1")
        whole.await()

        // Nothing while it isn't there, then all of it: never the workout alone.
        assertEquals(listOf(listOf("s1", "s2")), seen.filterNotNull().distinct())
    }
}
