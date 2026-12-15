package com.fitai.coach.ui.analytics

/** Units for labels: the server sends values already in the athlete's units. */
internal data class Units(val weight: String, val distance: String?) {
    /** A set's distance: metres, or feet for an athlete on miles. */
    val setDistance: String get() = if (distance == "miles") "ft" else "m"
}
