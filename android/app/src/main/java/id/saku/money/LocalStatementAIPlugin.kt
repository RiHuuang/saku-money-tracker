package id.saku.money

import android.graphics.BitmapFactory
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.JSArray
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import java.io.File
import kotlin.concurrent.thread
import kotlin.math.abs

// On-device text recognition for receipts and scanned statement pages (ML Kit).
// The old local language model was never reachable and has been removed.
@CapacitorPlugin(name = "LocalStatementAI")
class LocalStatementAIPlugin : Plugin() {
    private fun amountInk(bitmap: Bitmap, bounds: Rect): String? {
        val left = bounds.left.coerceIn(0, bitmap.width)
        val right = bounds.right.coerceIn(left, bitmap.width)
        val top = bounds.top.coerceIn(0, bitmap.height)
        val bottom = bounds.bottom.coerceIn(top, bitmap.height)
        if (right == left || bottom == top) return null
        val pixels = IntArray((right - left) * (bottom - top))
        bitmap.getPixels(pixels, 0, right - left, left, top, right - left, bottom - top)
        var red = 0
        var green = 0
        for (pixel in pixels) {
            val r = Color.red(pixel)
            val g = Color.green(pixel)
            val b = Color.blue(pixel)
            if (r > g + 35 && r > b + 35) red++
            if (g > r + 25 && g > b + 20) green++
        }
        return when {
            red >= 12 && red > green * 4 -> "expense"
            green >= 12 && green > red * 4 -> "income"
            else -> null
        }
    }
    override fun load() {
        // Free the space a model downloaded by an older build may still use (about 475 MB).
        val models = File(context.filesDir, "models")
        if (models.exists()) thread(name = "saku-model-cleanup") { models.deleteRecursively() }
    }

    @PluginMethod
    fun recognizeImage(call: PluginCall) {
        val encoded = call.getString("image") ?: run { call.reject("Image is required"); return }
        try {
            val bytes = Base64.decode(encoded, Base64.DEFAULT)
            val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                ?: throw IllegalArgumentException("Cannot decode page image")
            val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
            recognizer.process(InputImage.fromBitmap(bitmap, 0))
                .addOnSuccessListener { result ->
                    val lines = result.textBlocks.flatMap { it.lines }
                        .mapNotNull { line -> line.boundingBox?.let { it to line.text } }
                        .sortedBy { (bounds, _) -> bounds.centerY() }
                    val rows = mutableListOf<MutableList<Pair<Rect, String>>>()
                    for (line in lines) {
                        val previous = rows.lastOrNull()
                        val anchor = previous?.firstOrNull()?.first
                        val bounds = line.first
                        if (previous != null && anchor != null && abs(anchor.centerY() - bounds.centerY()) * 2 <= minOf(anchor.height(), bounds.height())) {
                            previous.add(line)
                        } else {
                            rows.add(mutableListOf(line))
                        }
                    }
                    val ordered = rows.map { row -> row.sortedBy { it.first.left } }
                    val coloredAmounts = JSArray()
                    val printedRupiah = Regex("""^IDR\s+\d{1,3}(?:\.\d{3})*,\d{2}$""")
                    // Keep color evidence on-device, only for distinctly colored printed IDR amount lines.
                    for ((rowIndex, row) in ordered.withIndex()) {
                        for ((bounds, text) in row) {
                            if (!printedRupiah.matches(text.trim())) continue
                            val direction = amountInk(bitmap, bounds) ?: continue
                            coloredAmounts.put(JSObject().put("rowIndex", rowIndex).put("text", text.trim()).put("direction", direction))
                        }
                    }
                    call.resolve(JSObject().apply {
                        put("text", result.text)
                        put("rows", ordered.joinToString("\n") { row -> row.joinToString(" ") { it.second } })
                        if (coloredAmounts.length() > 0) put("coloredAmounts", coloredAmounts)
                    })
                }
                .addOnFailureListener { call.reject(it.message ?: "OCR failed", it) }
                .addOnCompleteListener { bitmap.recycle(); recognizer.close() }
        } catch (e: Exception) { call.reject(e.message ?: "OCR failed", e) }
    }
}
