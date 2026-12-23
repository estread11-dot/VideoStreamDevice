package com.example.videostreamdevice

import android.content.Context
import android.util.AttributeSet
import android.view.View
import android.view.ViewGroup
import androidx.core.view.children
import androidx.core.view.isGone
import kotlin.math.max

/** Кнопки в строку, а кому не хватило места — на следующую. Каждая строка стоит посередине. */
class WrapLayout(context: Context, attrs: AttributeSet?) : ViewGroup(context, attrs) {
    private class Line(val views: MutableList<View> = ArrayList(), var width: Int = 0, var height: Int = 0)

    private val gap = (8 * resources.displayMetrics.density).toInt()
    private var lines = emptyList<Line>()

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val room = if (MeasureSpec.getMode(widthMeasureSpec) == MeasureSpec.UNSPECIFIED) Int.MAX_VALUE else MeasureSpec.getSize(widthMeasureSpec)
        val list = ArrayList<Line>()
        for (v in children) {
            if (v.isGone) continue
            measureChild(v, widthMeasureSpec, heightMeasureSpec)
            var line = list.lastOrNull()
            if (line == null || line.width + gap + v.measuredWidth > room) line = Line().also { list += it } else line.width += gap
            line.views += v
            line.width += v.measuredWidth
            line.height = max(line.height, v.measuredHeight)
        }
        lines = list
        setMeasuredDimension(resolveSize(list.maxOfOrNull { it.width } ?: 0, widthMeasureSpec), resolveSize(list.sumOf { it.height }, heightMeasureSpec))
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        var y = 0
        for (line in lines) {
            var x = (r - l - line.width) / 2
            for (v in line.views) {
                val top = y + (line.height - v.measuredHeight) / 2
                v.layout(x, top, x + v.measuredWidth, top + v.measuredHeight)
                x += v.measuredWidth + gap
            }
            y += line.height
        }
    }
}
