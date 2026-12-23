package com.example.videostreamdevice

import android.content.Context
import android.util.AttributeSet
import android.widget.LinearLayout

/** LinearLayout не шире android:maxWidth: на планшете карточки и кнопки не растягиваются на весь экран. */
class MaxWidthLayout(context: Context, attrs: AttributeSet?) : LinearLayout(context, attrs) {
    var limit = context.obtainStyledAttributes(attrs, intArrayOf(android.R.attr.maxWidth)).run {
        getDimensionPixelSize(0, Int.MAX_VALUE).also { recycle() }
    }
        set(v) { field = v; requestLayout() }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val room = MeasureSpec.getSize(widthMeasureSpec)
        super.onMeasure(if (room > limit) MeasureSpec.makeMeasureSpec(limit, MeasureSpec.getMode(widthMeasureSpec)) else widthMeasureSpec, heightMeasureSpec)
    }
}
