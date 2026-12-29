package com.qybaihe.botark.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.Dp
import com.qybaihe.botark.ui.theme.ArkColors

/** Same light and dark values as BOT_COLORS in GrokBotMark.tsx. */
private val MARK_COLORS = mapOf(
    "black" to (0xFF000000 to 0xFFFFFFFF),
    "brown" to (0xFFA06B39 to 0xFFA16B39),
    "red" to (0xFFFB2B3E to 0xFFFC2C3E),
    "orange" to (0xFFFD690F to 0xFFF9670E),
    "yellow" to (0xFFF59312 to 0xFFF69412),
    "green" to (0xFF14C16F to 0xFF14C370),
    "cyan" to (0xFF13B7A2 to 0xFF13B8A3),
    "blue" to (0xFF1E86FC to 0xFF1884FC),
    "violet" to (0xFF8F59F9 to 0xFF905AFB),
    "magenta" to (0xFFF93498 to 0xFFFB3499),
    "gray" to (0xFF959595 to 0xFF777777)
)

/** A still, flat version of the built-in avatar that the web client animates in 3D. */
@Composable
internal fun BotMark(shape: BotShape, color: String?, size: Dp) {
    val dark = ArkColors.current.canvas.luminance() < 0.5f
    val pair = color?.let { MARK_COLORS[it] } ?: MARK_COLORS.getValue("black")
    val ink = Color(if (dark) pair.second else pair.first)
    val outline = remember(shape) {
        PathParser().parsePathString(shape.outline).toPath().apply { fillType = PathFillType.EvenOdd }
    }
    val extra = remember(shape) { shape.extra?.let { PathParser().parsePathString(it).toPath() } }
    Canvas(Modifier.size(size)) {
        scale(this.size.width / 100f, pivot = Offset.Zero) {
            extra?.let { drawPath(it, ink) }
            drawPath(outline, ink)
        }
    }
}
