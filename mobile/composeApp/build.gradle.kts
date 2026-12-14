plugins {
    alias(libs.plugins.kotlin.multiplatform)
    alias(libs.plugins.android.kmp.library)
    alias(libs.plugins.compose.multiplatform)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.roborazzi)
}

kotlin {
    // A JVM target runs commonTest (view-model logic) without Robolectric, and
    // keeps Android-only APIs out of commonMain until the iOS targets join.
    jvm()

    android {
        namespace = "com.fitai.coach.ui"
        compileSdk = libs.versions.android.compileSdk.get().toInt()
        minSdk = libs.versions.android.minSdk.get().toInt()
        androidResources { enable = true }
        // Host (JVM) tests run the Roborazzi screenshot tests under Robolectric;
        // Compose resources (the fonts) load as Android resources there.
        withHostTest { isIncludeAndroidResources = true }
    }

    jvmToolchain(21)

    sourceSets {
        commonMain.dependencies {
            implementation(project(":core"))
            implementation(libs.compose.runtime)
            implementation(libs.compose.foundation)
            implementation(libs.compose.ui)
            implementation(libs.compose.material3)
            implementation(libs.compose.components.resources)
            implementation(libs.compose.ui.tooling.preview)
            implementation(libs.jb.lifecycle.viewmodel.compose)
            implementation(libs.jb.lifecycle.runtime.compose)
            implementation(libs.jb.navigation3.ui)
            implementation(libs.jb.navigationevent.compose)
            implementation(libs.koin.compose)
            implementation(libs.koin.compose.viewmodel)
        }
        androidMain.dependencies {
            // The photo picker and speech recogniser are activity results.
            implementation(libs.androidx.activity.compose)
            // Custom Tabs for Strava's consent page and external links.
            implementation(libs.androidx.browser)
            // Health Connect's permission request (an activity result).
            implementation(libs.health.connect.client)
            // Scanning a food's barcode (Google's code scanner, from Play services).
            implementation(libs.play.services.code.scanner)
        }
        commonTest.dependencies {
            implementation(kotlin("test"))
            implementation(libs.kotlinx.coroutines.test)
            implementation(libs.ktor.client.mock)
        }
        // UI tests render the real app on the desktop JVM (no emulator): the
        // test harness, and Skiko's native runtime for the build machine.
        jvmTest.dependencies {
            implementation(libs.compose.ui.test)
            implementation(compose.desktop.currentOs)
            // Dispatchers.Main on the desktop (view models' scope).
            implementation(libs.kotlinx.coroutines.swing)
        }
        getByName("androidHostTest").dependencies {
            implementation(libs.junit4)
            // runComposeUiTest: the screenshots render with the test clock under control.
            implementation(libs.compose.ui.test)
            implementation(libs.robolectric)
            implementation(libs.roborazzi)
            implementation(libs.roborazzi.compose)
        }
    }
}

// Robolectric runs offline: Gradle downloads its Android runtime jar as a
// verified dependency (gradle/verification-metadata.xml) instead of Robolectric
// fetching it from Maven Central at test time. The version is the one
// Robolectric maps to @Config(sdk = [35]); it changes with Robolectric upgrades.
val robolectricRuntime by configurations.creating
dependencies {
    robolectricRuntime(libs.robolectric.android.all)
}
val robolectricJars = tasks.register<Sync>("robolectricJars") {
    group = "verification"
    description = "Copies the Robolectric Android runtime jar for offline screenshot tests."
    from(robolectricRuntime)
    into(layout.buildDirectory.dir("robolectric-jars"))
}
val robolectricJarsDir = layout.buildDirectory.dir("robolectric-jars").map { it.asFile.absolutePath }
tasks.withType<Test>().configureEach {
    dependsOn(robolectricJars)
    systemProperty("robolectric.offline", "true")
    systemProperty("robolectric.dependency.dir", robolectricJarsDir.get())
    // Robolectric's Android runtime and native graphics outgrow the default
    // 512 MB heap; at that size the screenshot tests spend minutes in GC.
    maxHeapSize = "2g"
    // The layout gallery (LayoutGalleryTest) draws some thirty screens, which
    // takes longer than the minute kotlinx-coroutines-test gives a test body.
    if (providers.environmentVariable("FITAI_GALLERY_UPSTREAM").isPresent) {
        systemProperty("kotlinx.coroutines.test.default_timeout", "10m")
    }
}

compose.resources {
    packageOfResClass = "com.fitai.coach.ui.resources"
    publicResClass = false
    generateResClass = always
}

// Reference screenshots live in the repository: `recordRoborazzi…` rewrites
// them, `verifyRoborazzi…` (CI) fails when a render differs.
roborazzi {
    outputDir.set(file("src/androidHostTest/snapshots"))
}
