package org.thenets.mumbleneo.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdatePolicyTest {
    private val day = UpdateSchedule.INTERVAL_MS

    @Test
    fun releaseBuildsRunTheUpdaterDebugBuildsOnlyWhenAsked() {
        assertEquals(UpdaterSwitch.On, UpdaterSwitch.decide(debugBuild = false, flag = null))
        // The extra is debug-only: a release build cannot be turned off (or on) from outside.
        assertEquals(UpdaterSwitch.On, UpdaterSwitch.decide(debugBuild = false, flag = false))
        assertEquals(UpdaterSwitch.OffDebug, UpdaterSwitch.decide(debugBuild = true, flag = null))
        assertEquals(UpdaterSwitch.OffDebug, UpdaterSwitch.decide(debugBuild = true, flag = false))
        assertEquals(UpdaterSwitch.On, UpdaterSwitch.decide(debugBuild = true, flag = true))
    }

    @Test
    fun theFeedIsTheSiteUnlessADebugBuildOverridesIt() {
        val site = UpdateFeed.resolve(false, "http://10.0.2.2:8765", UpdateVectors.SAMPLE_KEY)
        assertEquals("https://dist.thenets.org/mumble-neo/stable/manifest.json", site.manifestUrl(UpdateChannel.STABLE))
        assertEquals("https://dist.thenets.org/mumble-neo/beta/manifest.json.sig", site.signatureUrl(UpdateChannel.BETA))
        assertTrue(site.key.contentEquals(UpdateVectors.siteKey))
        assertFalse(site.overridden)
        assertFalse(site.allowHttp)

        assertEquals(site, UpdateFeed.resolve(true, null, null))
        assertEquals(site, UpdateFeed.resolve(true, "file:///sdcard/x", "short"))
        assertEquals(site, UpdateFeed.resolve(true, "http://", null))

        val local = UpdateFeed.resolve(true, "http://10.0.2.2:8765/", UpdateVectors.SAMPLE_KEY)
        assertEquals("http://10.0.2.2:8765/mumble-neo/beta/manifest.json", local.manifestUrl(UpdateChannel.BETA))
        assertTrue(local.key.contentEquals(UpdateVectors.sampleKey))
        assertTrue(local.allowHttp)

        // Only a key: the site's URL with a test key (and https only).
        val keyOnly = UpdateFeed.resolve(true, null, UpdateVectors.SAMPLE_KEY)
        assertEquals("https://dist.thenets.org/mumble-neo", keyOnly.base)
        assertTrue(keyOnly.overridden)
        assertFalse(keyOnly.allowHttp)
        // Only a base: the site's key.
        val baseOnly = UpdateFeed.resolve(true, "https://mirror.example/sub", null)
        assertEquals("https://mirror.example/sub/mumble-neo", baseOnly.base)
        assertTrue(baseOnly.key.contentEquals(UpdateVectors.siteKey))

        assertTrue(UpdateFeed.isUnpublished(404))
        assertTrue(UpdateFeed.isUnpublished(410))
        assertFalse(UpdateFeed.isUnpublished(500))
        assertFalse(UpdateFeed.isUnpublished(200))
    }

    @Test
    fun channels() {
        assertEquals(UpdateChannel.STABLE, UpdateChannel.DEFAULT)
        assertEquals(UpdateChannel.BETA, UpdateChannel.of("beta"))
        assertEquals(UpdateChannel.STABLE, UpdateChannel.of("nightly"))
        assertEquals(UpdateChannel.STABLE, UpdateChannel.of(null))
    }

    @Test
    fun settingsRoundTripAndReadLeniently() {
        val s = UpdateSettings(UpdateChannel.BETA, automatic = false, lastCheck = 123, lastResult = "Up to date", skipped = 2000, checkedWith = 1000)
        assertEquals(s, UpdateSettings.fromJson(s.toJson()))
        assertEquals(UpdateSettings(), UpdateSettings.fromJson(null))
        assertEquals(UpdateSettings(), UpdateSettings.fromJson("{nope"))
        val odd = UpdateSettings.fromJson("""{"channel":"weird","lastCheck":-5,"skipped":-1}""")
        assertEquals(UpdateSettings(), odd)
        assertTrue(UpdateSettings().automatic)
    }

    @Test
    fun aNewVersionForgetsTheLastVerdict() {
        val s = UpdateSettings(UpdateChannel.BETA, lastCheck = 123, lastResult = "Version 0.2.0 is available.", skipped = 2000, checkedWith = 1000)
        assertSame(s, s.forInstalled(1000))
        val after = s.forInstalled(2000)
        assertEquals(UpdateSettings(UpdateChannel.BETA, skipped = 2000), after)
        assertTrue(UpdateSchedule.due(after, 10 * day))
        // Stored before checkedWith existed: kept.
        val old = UpdateSettings(lastCheck = 5, lastResult = "Up to date")
        assertSame(old, old.forInstalled(2000))
    }

    @Test
    fun checksAtMostDailyAndOnlyWhenAutomatic() {
        val now = 10 * day
        assertTrue(UpdateSchedule.due(UpdateSettings(), now))
        assertFalse(UpdateSchedule.due(UpdateSettings(automatic = false), now))
        assertFalse(UpdateSchedule.due(UpdateSettings(lastCheck = now - day + 1), now))
        assertTrue(UpdateSchedule.due(UpdateSettings(lastCheck = now - day), now))
        assertFalse(UpdateSchedule.due(UpdateSettings(lastCheck = now - 60_000), now))
        // A clock set back: the stored time is in the future, check again.
        assertTrue(UpdateSchedule.due(UpdateSettings(lastCheck = now + 2 * 3600_000), now))
        assertFalse(UpdateSchedule.due(UpdateSettings(lastCheck = now + 60_000), now))
    }

    private fun update(code: Long): UpdateCheck.Outcome.Available {
        val apk = UpdateManifest.parse(UpdateVectors.bytes("sample-manifest.json"), "mumble-neo", "beta")
            .artifacts.first { it.platform == "android" }.copy(versionCode = code)
        return UpdateCheck.Outcome.Available("v$code", "", apk)
    }

    @Test
    fun anAutomaticUpdateNeverInterruptsACall() {
        val o = UpdateOffers()
        val u = update(2000)
        // Busy: held, nothing shown.
        assertNull(o.found(u, UpdateOffers.Trigger.AUTOMATIC, busy = true, skipped = 0))
        assertSame(u, o.held)
        // The session ends: shown once.
        assertSame(u, o.idle())
        assertNull(o.idle())
        // Not busy: at once.
        assertSame(u, o.found(u, UpdateOffers.Trigger.AUTOMATIC, busy = false, skipped = 0))
        assertNull(o.held)
    }

    @Test
    fun aManualCheckOffersAtOnceEvenDuringACall() {
        val o = UpdateOffers()
        val u = update(2000)
        o.found(u, UpdateOffers.Trigger.AUTOMATIC, busy = true, skipped = 0)
        assertSame(u, o.found(u, UpdateOffers.Trigger.MANUAL, busy = true, skipped = 0))
        // Not offered again when the call ends: the user has seen it.
        assertNull(o.idle())
        assertTrue(UpdateOffers.warnsOfDisconnect(busy = true))
        assertFalse(UpdateOffers.warnsOfDisconnect(busy = false))
    }

    @Test
    fun aSkippedVersionIsNotOfferedAutomatically() {
        val o = UpdateOffers()
        assertNull(o.found(update(2000), UpdateOffers.Trigger.AUTOMATIC, busy = false, skipped = 2000))
        assertNull(o.found(update(2000), UpdateOffers.Trigger.AUTOMATIC, busy = true, skipped = 2000))
        assertNull(o.held)
        // A newer one is.
        assertTrue(o.found(update(3000), UpdateOffers.Trigger.AUTOMATIC, busy = false, skipped = 2000) != null)
        // "Check now" shows even the skipped one.
        assertTrue(o.found(update(2000), UpdateOffers.Trigger.MANUAL, busy = false, skipped = 2000) != null)
    }

    @Test
    fun holdsTheNewestOnly() {
        val o = UpdateOffers()
        o.found(update(3000), UpdateOffers.Trigger.AUTOMATIC, busy = true, skipped = 0)
        o.found(update(2000), UpdateOffers.Trigger.AUTOMATIC, busy = true, skipped = 0)
        assertEquals(3000L, o.held!!.versionCode)
        o.found(update(4000), UpdateOffers.Trigger.AUTOMATIC, busy = true, skipped = 0)
        assertEquals(4000L, o.held!!.versionCode)
        o.clear()
        assertNull(o.idle())
    }
}
