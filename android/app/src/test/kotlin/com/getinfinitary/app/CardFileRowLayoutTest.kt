package com.getinfinitary.app

import android.app.Application
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import com.getinfinitary.kit.PhoneCardFile
import com.getinfinitary.kit.PhoneCardFileOpening
import com.getinfinitary.kit.PhoneFileSize
import com.getinfinitary.kit.PhoneMessages
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * #3467: downloading a large file with a long name on a phone must not middle-truncate across the separator and cut
 * digits off the downloaded amount ("3.0 MB of 70.2 MB" instead of "23.0 MB of 70.2 MB"). While downloading, the
 * progress stands on its own line under the file name; at rest, name and size share a line with only the name giving way.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(application = Application::class, sdk = [35], qualifiers = "w320dp-h640dp-xhdpi")
class CardFileRowLayoutTest : PhoneScreenFixture() {
    private val video = PhoneCardFile(
        id = "f-video",
        name = "decision_card_walkthrough_recording_final.mp4",
        bytes = 73_610_035,
        sha256 = "1".repeat(64),
    )

    @Test fun downloadingRowStacksProgressUnderFileNameWhileRestingStaysOneLine() {
        val received = 24_117_248 // 23.0 MB of 70.2 MB
        val downloading = PhoneCardFileOpening.State(reading = PhoneCardFileOpening.Reading(video.id, received))
        val resting = PhoneCardFileOpening.State()
        val second = video.copy(id = "f-resting")
        compose.setContent {
            PhoneLook {
                Column(Modifier.fillMaxWidth().background(LocalPalette.current.raised).padding(PhoneTheme.space4)) {
                    CardFileRow(video, downloading, busy = true, onOpen = {}, onCancel = {})
                    CardFileRow(second, resting, busy = false, onOpen = {}, onCancel = {})
                }
            }
        }
        val expectedProgress = PhoneMessages.`phoneCardFileProgress`(
            PhoneFileSize.words(received), PhoneFileSize.words(video.bytes),
        )
        val lines = compose.onAllNodesWithTag("card-file-line")
        lines[0].assertTextEquals("${video.name} · $expectedProgress")
        lines[1].assertTextEquals("${second.name} · ${PhoneFileSize.words(second.bytes)}")
        val downloadingHeight = lines[0].getBoundsInRoot().height
        val restingHeight = lines[1].getBoundsInRoot().height
        assertTrue(
            "Expected downloading line ($downloadingHeight) to stack taller than resting line ($restingHeight)",
            downloadingHeight >= restingHeight + 10.dp,
        )
    }
}
