package com.example.mindmap

import android.content.Context
import android.graphics.*
import android.webkit.WebView
import android.webkit.WebViewClient
import java.util.concurrent.ConcurrentHashMap
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.text.Layout
import android.text.StaticLayout
import android.text.TextPaint
import android.text.SpannableStringBuilder
import android.text.style.RelativeSizeSpan
import android.text.style.StyleSpan
import android.text.style.ForegroundColorSpan
import android.text.style.UnderlineSpan
import android.text.Spanned
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min

class MindMapView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : View(context, attrs) {

    val root: Node = Node(text = "Tiling", x = 600f, y = 400f, borderColor = 0xFF00BCD4.toInt())
    var selectedNode: Node? = root
    var mode: Mode = Mode.SELECT
    var linkPickMode = false
    var linkPickSource: Node? = null
    var lassoMode = false
    val selectedNodes = mutableListOf<Node>()

    private var offsetX = 0f
    private var offsetY = 0f
    private var scale = 1f

    private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 4f
    }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#1E1E1E")
        style = Paint.Style.FILL
    }
    private val selectedFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#2A2A2A")
        style = Paint.Style.FILL
    }
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textSize = 36f
        textAlign = Paint.Align.CENTER
        typeface = Typeface.DEFAULT
    }
    private val textPaintBold = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textSize = 36f
        textAlign = Paint.Align.CENTER
        typeface = Typeface.DEFAULT_BOLD
    }
    private val textPaintItalic = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textSize = 36f
        textAlign = Paint.Align.CENTER
        typeface = Typeface.create(Typeface.DEFAULT, Typeface.ITALIC)
    }

    private fun computeNodeBounds(node: Node): RectF {
        val spanned = markdownToSpanned(node.text)
        val plainWidth = textPaint.measureText(node.text.take(40))
        val maxContentWidth = if (plainWidth < 140f) maxOf(plainWidth + 40f, 100f) else 280f
        val textWidth = maxContentWidth.toInt().coerceAtLeast(60)
        val layoutPaint = TextPaint(textPaint).apply { textAlign = Paint.Align.LEFT }

        val fullLayout = StaticLayout.Builder.obtain(spanned, 0, spanned.length, layoutPaint, textWidth)
            .setAlignment(Layout.Alignment.ALIGN_CENTER)
            .setIncludePad(false)
            .build()

        val isLarge = fullLayout.lineCount > 3 || fullLayout.height > 120
        val displayLayout = if (node.expanded || !isLarge) {
            fullLayout
        } else {
            StaticLayout.Builder.obtain(spanned, 0, spanned.length, layoutPaint, textWidth)
                .setAlignment(Layout.Alignment.ALIGN_CENTER)
                .setIncludePad(false)
                .setMaxLines(2)
                .setEllipsize(android.text.TextUtils.TruncateAt.END)
                .build()
        }

        val contentWidth = maxOf(displayLayout.width.toFloat() + 36f, 90f)
        var contentHeight = displayLayout.height.toFloat() + 28f
        // Reserve space for tables when expanded
        if (node.expanded) {
            val tables = extractTables(node.text)
            for (t in tables) {
                val clean = t.filter { row ->
                    val cells = row.trim('|').split("|").map { it.trim() }
                    cells.none { it.matches(Regex("^-+$")) || it.isEmpty() }
                }
                contentHeight += clean.size * 32f + 12f
            }
        }
        return RectF(
            node.x - contentWidth / 2,
            node.y - contentHeight / 2,
            node.x + contentWidth / 2,
            node.y + contentHeight / 2
        )
    }

    private fun markdownToSpanned(text: String): Spanned {
        val sb = SpannableStringBuilder()
        val lines = text.split("\n")
        for (raw in lines) {
            val line = raw.trim()
            if (line.startsWith("# ")) {
                val start = sb.length
                sb.append(line.substring(2)).append("\n")
                sb.setSpan(RelativeSizeSpan(1.6f), start, sb.length - 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                sb.setSpan(StyleSpan(Typeface.BOLD), start, sb.length - 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            } else if (line.startsWith("## ")) {
                val start = sb.length
                sb.append(line.substring(3)).append("\n")
                sb.setSpan(RelativeSizeSpan(1.35f), start, sb.length - 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                sb.setSpan(StyleSpan(Typeface.BOLD), start, sb.length - 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            } else if (line.startsWith("### ")) {
                val start = sb.length
                sb.append(line.substring(4)).append("\n")
                sb.setSpan(RelativeSizeSpan(1.2f), start, sb.length - 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                sb.setSpan(StyleSpan(Typeface.BOLD), start, sb.length - 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            } else if (line.startsWith("|") && line.endsWith("|")) {
                continue
            } else {
                var remaining = line
                var idx = 0
                while (true) {
                    val open = remaining.indexOf("[", idx)
                    if (open < 0) break
                    val close = remaining.indexOf("]", open)
                    val paren = remaining.indexOf("(", close)
                    val endParen = remaining.indexOf(")", paren)
                    if (close > open && paren == close + 1 && endParen > paren) {
                        val linkText = remaining.substring(open + 1, close)
                        val before = remaining.substring(idx, open)
                        if (before.isNotEmpty()) sb.append(before)
                        val start = sb.length
                        sb.append(linkText)
                        sb.setSpan(ForegroundColorSpan(Color.parseColor("#4FC3F7")), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        sb.setSpan(UnderlineSpan(), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        idx = endParen + 1
                    } else {
                        idx = open + 1
                    }
                }
                if (idx < remaining.length) sb.append(remaining.substring(idx))
                sb.append("\n")
            }
        }
        if (sb.isEmpty()) sb.append(" ")
        return sb
    }

    private fun extractTables(text: String): List<List<String>> {
        val tables = mutableListOf<List<String>>()
        val lines = text.split("\n")
        var current = mutableListOf<String>()
        for (line in lines) {
            val t = line.trim()
            if (t.startsWith("|") && t.endsWith("|") && t.contains("|")) {
                current.add(t)
            } else if (current.isNotEmpty()) {
                tables.add(current.toList())
                current.clear()
            }
        }
        if (current.isNotEmpty()) tables.add(current)
        return tables
    }

    private fun drawTable(canvas: Canvas, tableLines: List<String>, left: Float, top: Float, width: Float) {
        if (tableLines.isEmpty()) return
        val rows = tableLines.map { line ->
            line.trim('|').split("|").map { it.trim() }
        }
        if (rows.isEmpty()) return
        val cols = rows.maxOf { it.size }
        val rowHeight = 32f
        val colWidth = width / cols.coerceAtLeast(1)
        val tableHeight = rows.size * rowHeight

        val gridPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#555555")
            style = Paint.Style.STROKE
            strokeWidth = 1.5f
        }
        val headerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#333333")
            style = Paint.Style.FILL
        }
        val cellPaint = TextPaint(textPaint).apply {
            textSize = 20f
            textAlign = Paint.Align.CENTER
            color = Color.WHITE
        }

        if (rows.isNotEmpty()) {
            canvas.drawRect(left, top, left + width, top + rowHeight, headerPaint)
        }

        for (r in 0..rows.size) {
            val y = top + r * rowHeight
            canvas.drawLine(left, y, left + width, y, gridPaint)
        }
        for (c in 0..cols) {
            val x = left + c * colWidth
            canvas.drawLine(x, top, x, top + tableHeight, gridPaint)
        }

        for ((ri, row) in rows.withIndex()) {
            for ((ci, cell) in row.withIndex()) {
                if (ci >= cols) continue
                val cx = left + ci * colWidth + colWidth / 2
                val cy = top + ri * rowHeight + rowHeight * 0.7f
                canvas.drawText(cell, cx, cy, cellPaint)
            }
        }
    }

    private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#4CAF50")
        strokeWidth = 5f
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
    }
    private val annotationPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.RED
        strokeWidth = 4f
        style = Paint.Style.STROKE
        strokeJoin = Paint.Join.ROUND
        strokeCap = Paint.Cap.ROUND
    }

    private val scaleDetector = ScaleGestureDetector(context, ScaleListener())
    private var lastX = 0f
    private var lastY = 0f
    private var isDraggingNode = false
    private var currentStrokeColor = Color.RED
    private var currentStrokeWidth = 4f
    private var currentStrokeAlpha = 255
    private var currentStroke: Stroke? = null

    fun setStrokeColor(c: Int) { currentStrokeColor = c }
    fun setStrokeWidth(w: Float) { currentStrokeWidth = w }
    fun setStrokeAlpha(a: Int) { currentStrokeAlpha = a }

    private val nodeBitmaps = ConcurrentHashMap<Long, Bitmap>()

    private fun renderNodeToBitmap(node: Node, width: Int, height: Int, callback: (Bitmap) -> Unit) {
        val html = if (node.html.isNotEmpty()) node.html else markdownToHtml(node.text)
        val webView = WebView(context).apply {
            settings.javaScriptEnabled = true
            setBackgroundColor(Color.TRANSPARENT)
            layout(0, 0, width, height)
        }
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                view?.postDelayed({
                    val bmp = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                    val c = Canvas(bmp)
                    view.draw(c)
                    if (bmp.width > 0 && bmp.height > 0) {
                        nodeBitmaps[node.id] = bmp
                        callback(bmp)
                        postInvalidate()
                    }
                }, 100)
            }
        }
        webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null)
    }

    fun preloadComplexBitmaps() {
        fun walk(n: Node) {
            if (n.text.contains("|") || n.text.contains("#") || n.text.contains("[")) {
                val bounds = computeNodeBounds(n)
                val w = maxOf((bounds.width() - 12).toInt(), 120)
                val h = maxOf((bounds.height() - 12).toInt(), 60)
                renderNodeToBitmap(n, w, h) { }
            }
            n.children.forEach { walk(it) }
        }
        walk(root)
    }

    private fun markdownToHtml(md: String): String {
        val lines = md.split("\n")
        val sb = StringBuilder()
        var inTable = false
        for (line in lines) {
            val t = line.trim()
            if (t.startsWith("|") && t.endsWith("|") && t.contains("|")) {
                if (!inTable) { sb.append("<table border='1' style='border-collapse:collapse'>"); inTable = true }
                if (t.matches(Regex("^\\|[-| ]+\\|$"))) continue
                val cells = t.trim('|').split("|").map { it.trim() }
                sb.append("<tr>")
                cells.forEach { sb.append("<td style='border:1px solid #555;padding:4px 8px'>$it</td>") }
                sb.append("</tr>")
            } else {
                if (inTable) { sb.append("</table>"); inTable = false }
                var processed = t
                    .replace(Regex("^### (.+)$"), "<h3>$1</h3>")
                    .replace(Regex("^## (.+)$"), "<h2>$1</h2>")
                    .replace(Regex("^# (.+)$"), "<h1>$1</h1>")
                    .replace(Regex("\\*\\*(.+?)\\*\\*"), "<b>$1</b>")
                    .replace(Regex("\\*(.+?)\\*"), "<i>$1</i>")
                    .replace(Regex("\\[(.+?)\\]\\((.+?)\\)"), "<a href='$2'>$1</a>")
                if (!processed.startsWith("<h") && processed.isNotEmpty()) processed += "<br>"
                sb.append(processed)
            }
        }
        if (inTable) sb.append("</table>")
        return """
            <html><head><style>
            body { margin: 0; padding: 8px; color: white; background: transparent; font-family: sans-serif; font-size: 16px; }
            h1 { font-size: 1.6em; margin: 4px 0; }
            h2 { font-size: 1.35em; margin: 4px 0; }
            h3 { font-size: 1.2em; margin: 4px 0; }
            table { border-collapse: collapse; margin: 6px 0; }
            td, th { border: 1px solid #555; padding: 4px 8px; }
            a { color: #4FC3F7; }
            </style></head><body>${sb}</body></html>
        """.trimIndent()
    }

    fun regenerateBitmap(node: Node) {
        nodeBitmaps.remove(node.id)
        if (node.text.contains("|") || node.text.contains("#") || node.text.contains("[")) {
            val bounds = computeNodeBounds(node)
            val w = maxOf((bounds.width() - 12).toInt(), 120)
            val h = maxOf((bounds.height() - 12).toInt(), 60)
            renderNodeToBitmap(node, w, h) { }
        }
    }

    var onNodeMenuRequested: ((Node) -> Unit)? = null

    private var stylusActive = false
    private var stylusPointerId = -1
    private var longPressStart = 0L
    private var longPressNode: Node? = null

    private fun isStylusEvent(event: MotionEvent, index: Int = 0): Boolean {
        val tool = event.getToolType(index)
        return tool == MotionEvent.TOOL_TYPE_STYLUS || tool == MotionEvent.TOOL_TYPE_ERASER
    }

    private fun shouldRejectPalm(event: MotionEvent): Boolean {
        // If a stylus is currently active, reject finger/palm touches
        if (stylusActive) {
            val index = event.actionIndex
            if (!isStylusEvent(event, index)) return true
        }
        return false
    }

    enum class Mode { SELECT, ANNOTATE, HAND, ERASER }

    // Simple undo stack for strokes and node moves
    private val undoStack = mutableListOf<UndoAction>()
    private data class UndoAction(
        val type: String,
        val node: Node,
        val stroke: Stroke? = null,
        val oldX: Float = 0f,
        val oldY: Float = 0f
    )

    init {
        setBackgroundColor(Color.parseColor("#121212"))
        // Add some sample children for demo
        val a1 = Node(text = "A", x = 900f, y = 300f, borderColor = 0xFF4CAF50.toInt())
        val a2 = Node(text = "A", x = 1150f, y = 300f, borderColor = 0xFFFFC107.toInt())
        val b = Node(text = "# Section\nSome text with [a link](https://example.com).\n\n| Col1 | Col2 |\n|------|------|\n| A    | B    |\n| C    | D    |", x = 900f, y = 500f, borderColor = 0xFF4CAF50.toInt())
        val c = Node(text = "C", x = 350f, y = 400f, borderColor = 0xFF4CAF50.toInt())
        root.addChild(a1)
        a1.addChild(a2)
        root.addChild(b)
        root.addChild(c)
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        canvas.save()
        canvas.translate(offsetX, offsetY)
        canvas.scale(scale, scale)

        drawConnections(canvas, root)
        drawSoftEdges(canvas)
        drawClouds(canvas)
        drawNode(canvas, root)

        canvas.restore()

        // Draw zoom-independent controls for selected node
        selectedNode?.let { if (it.isVisible()) drawNodeControls(canvas, it) }
    }

    private fun drawNodeControls(canvas: Canvas, node: Node) {
        val bounds = computeNodeBounds(node)
        // Convert world bounds to screen coordinates
        val screenLeft = bounds.left * scale + offsetX
        val screenTop = bounds.top * scale + offsetY
        val screenRight = bounds.right * scale + offsetX
        val screenBottom = bounds.bottom * scale + offsetY
        val screenCenterY = (screenTop + screenBottom) / 2

        val btnSize = 45f
        val btnPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#555555")
            style = Paint.Style.FILL
        }
        val iconPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            textSize = 25f
            textAlign = Paint.Align.CENTER
        }

        // Positions relative to node on screen
        val positions = mutableListOf<Pair<String, PointF>>()

        // ⋯ above left
        positions.add("⋯" to PointF(screenLeft + 20f, screenTop - 30f))
        // T above right
        positions.add("T" to PointF(screenRight - 20f, screenTop - 30f))
        // + on the left
        positions.add("+" to PointF(screenLeft - 28f, screenCenterY))
        // * below
        positions.add("*" to PointF((screenLeft + screenRight) / 2, screenBottom + 30f))

        // Fold triangle on the right (if has children)
        if (node.children.isNotEmpty()) {
            val foldPos = PointF(screenRight + 28f, screenCenterY)
            canvas.drawCircle(foldPos.x, foldPos.y, btnSize / 2, btnPaint)
            val tri = Path()
            val s = 10f
            if (node.folded) {
                // point right
                tri.moveTo(foldPos.x - s / 2, foldPos.y - s / 2)
                tri.lineTo(foldPos.x + s / 2, foldPos.y)
                tri.lineTo(foldPos.x - s / 2, foldPos.y + s / 2)
            } else {
                // point down
                tri.moveTo(foldPos.x - s / 2, foldPos.y - s / 3)
                tri.lineTo(foldPos.x + s / 2, foldPos.y - s / 3)
                tri.lineTo(foldPos.x, foldPos.y + s / 2)
            }
            tri.close()
            canvas.drawPath(tri, Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE; style = Paint.Style.FILL })
        }

        // Draw the circular buttons
        for ((label, pos) in positions) {
            canvas.drawCircle(pos.x, pos.y, btnSize / 2, btnPaint)
            canvas.drawText(label, pos.x, pos.y + 7f, iconPaint)
        }
    }

    private fun drawConnections(canvas: Canvas, node: Node) {
        if (!node.isVisible()) return
        for (child in node.children) {
            if (child.isVisible()) {
                val path = Path()
                path.moveTo(node.x, node.y)
                val midX = (node.x + child.x) / 2
                path.cubicTo(midX, node.y, midX, child.y, child.x, child.y)
                linePaint.color = Color.parseColor("#4CAF50")
                canvas.drawPath(path, linePaint)
                drawConnections(canvas, child)
            }
        }
    }

    private fun drawSoftEdges(canvas: Canvas) {
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 3f
            pathEffect = android.graphics.DashPathEffect(floatArrayOf(12f, 8f), 0f)
        }
        fun walk(n: Node) {
            for (edge in n.softEdges) {
                val target = findNodeById(edge.toId) ?: continue
                if (!n.isVisible() || !target.isVisible()) continue
                paint.color = edge.color
                val path = Path()
                path.moveTo(n.x, n.y)
                val midX = (n.x + target.x) / 2
                path.cubicTo(midX, n.y, midX, target.y, target.x, target.y)
                canvas.drawPath(path, paint)
            }
            n.children.forEach { walk(it) }
        }
        walk(root)
    }

    private fun drawClouds(canvas: Canvas) {
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 6f
            alpha = 180
        }
        fun walk(n: Node) {
            n.cloud?.let { cloud ->
                val bounds = computeSubtreeBounds(n)
                paint.color = cloud.color
                canvas.drawRoundRect(bounds.left - 20f, bounds.top - 20f, bounds.right + 20f, bounds.bottom + 20f, 40f, 40f, paint)
            }
            if (!n.folded) n.children.forEach { walk(it) }
        }
        walk(root)
    }

    private fun computeSubtreeBounds(node: Node): RectF {
        var b = computeNodeBounds(node)
        if (!node.folded) {
            for (c in node.children) {
                b.union(computeSubtreeBounds(c))
            }
        }
        return b
    }

    private fun findNodeById(id: Long): Node? {
        fun walk(n: Node): Node? {
            if (n.id == id) return n
            for (c in n.children) {
                val r = walk(c)
                if (r != null) return r
            }
            return null
        }
        return walk(root)
    }

    private fun drawNode(canvas: Canvas, node: Node) {
        if (!node.isVisible()) return

        // Annotations relative to node (only if layer visible and not folded)
        if (!node.folded && node.layerVisible) {
            canvas.save()
            canvas.translate(node.x, node.y)
            for (stroke in node.annotations) {
                annotationPaint.color = stroke.color
                annotationPaint.alpha = stroke.alpha
                // Use average width if pressure data exists, else base width
                val avgWidth = if (stroke.widths.isNotEmpty()) {
                    stroke.widths.average().toFloat()
                } else {
                    stroke.width
                }
                annotationPaint.strokeWidth = avgWidth
                canvas.drawPath(stroke.toPath(), annotationPaint)
            }
            canvas.restore()
        }

        // Rich markdown node with consistent bounds
        val bounds = computeNodeBounds(node)
        val radius = min(bounds.height() / 2, 28f)

        val fill = if (node == selectedNode) selectedFillPaint else fillPaint
        canvas.drawRoundRect(bounds, radius, radius, fill)

        borderPaint.color = if (node == selectedNode || selectedNodes.contains(node)) Color.WHITE else node.borderColor
        borderPaint.strokeWidth = if (node == selectedNode || selectedNodes.contains(node)) 5f else 3.5f
        canvas.drawRoundRect(bounds, radius, radius, borderPaint)

        // Rebuild layout for drawing (same logic as bounds)
        val spanned = markdownToSpanned(node.text)
        val plainWidth = textPaint.measureText(node.text.take(40))
        val maxContentWidth = if (plainWidth < 140f) maxOf(plainWidth + 40f, 100f) else 280f
        val textWidth = maxContentWidth.toInt().coerceAtLeast(60)
        val layoutPaint = TextPaint(textPaint).apply { textAlign = Paint.Align.LEFT }
        val fullLayout = StaticLayout.Builder.obtain(spanned, 0, spanned.length, layoutPaint, textWidth)
            .setAlignment(Layout.Alignment.ALIGN_CENTER)
            .setIncludePad(false)
            .build()
        val isLarge = fullLayout.lineCount > 3 || fullLayout.height > 120
        val displayLayout = if (node.expanded || !isLarge) {
            fullLayout
        } else {
            StaticLayout.Builder.obtain(spanned, 0, spanned.length, layoutPaint, textWidth)
                .setAlignment(Layout.Alignment.ALIGN_CENTER)
                .setIncludePad(false)
                .setMaxLines(2)
                .setEllipsize(android.text.TextUtils.TruncateAt.END)
                .build()
        }

        // Single path: always render from HTML when available
        val source = if (node.html.isNotEmpty()) node.html else node.text
        val hasComplex = source.contains("<table") || source.contains("<h") || source.contains("|") || source.contains("#")
        val bmp = if (hasComplex) nodeBitmaps[node.id] else null
        if (bmp != null && bmp.width > 10 && bmp.height > 10) {
            val src = if (!node.expanded && bmp.height > 50) {
                Bitmap.createBitmap(bmp, 0, 0, bmp.width, minOf(bmp.height, 50))
            } else bmp
            canvas.drawBitmap(src, bounds.left + 6f, bounds.top + 6f, null)
        } else {
            // Reliable text rendering with vertical center
            // For single-line, use baseline centering; for multi-line use layout
            if (displayLayout.lineCount <= 1 && !node.text.contains("\n")) {
                val baseline = bounds.centerY() - (textPaint.descent() + textPaint.ascent()) / 2f
                canvas.drawText(node.text, node.x, baseline, textPaint)
            } else {
                val textX = node.x - displayLayout.width / 2f
                val textY = bounds.centerY() - displayLayout.height / 2f
                canvas.save()
                canvas.translate(textX, textY)
                displayLayout.draw(canvas)
                canvas.restore()
            }
            // Kick off bitmap for complex nodes
            if (hasComplex && nodeBitmaps[node.id] == null) {
                val w = maxOf((bounds.width() - 12).toInt(), 100)
                val h = maxOf((bounds.height() - 12).toInt(), 40)
                renderNodeToBitmap(node, w, h) { }
            }
        }

        // Task checkbox
        val state = node.computedTaskState()
        if (state != TaskState.NONE) {
            val cbX = bounds.left - 18f
            val cbY = bounds.centerY()
            val cbPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = when (state) {
                    TaskState.DONE -> Color.parseColor("#4CAF50")
                    TaskState.IN_PROGRESS -> Color.parseColor("#FFC107")
                    else -> Color.parseColor("#555555")
                }
                style = Paint.Style.STROKE
                strokeWidth = 3f
            }
            canvas.drawRoundRect(cbX - 10f, cbY - 10f, cbX + 10f, cbY + 10f, 4f, 4f, cbPaint)
            if (state == TaskState.DONE) {
                canvas.drawText("✓", cbX, cbY + 6f, Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = Color.WHITE; textSize = 16f; textAlign = Paint.Align.CENTER
                })
            } else if (state == TaskState.IN_PROGRESS) {
                canvas.drawLine(cbX - 6f, cbY, cbX + 6f, cbY, Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = Color.WHITE; strokeWidth = 3f
                })
            }
        }

        // Priority badge
        if (node.priority > 0) {
            val px = bounds.right + 16f
            val py = bounds.top + 12f
            val pPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = when (node.priority) {
                    5 -> Color.RED
                    4 -> Color.parseColor("#FF9800")
                    3 -> Color.parseColor("#FFC107")
                    else -> Color.parseColor("#4CAF50")
                }
                style = Paint.Style.FILL
            }
            canvas.drawCircle(px, py, 12f, pPaint)
            canvas.drawText("${node.priority}", px, py + 5f, Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE; textSize = 14f; textAlign = Paint.Align.CENTER
            })
        }

        // Layer icon (selected node only, drawn in controls area later)
        val isLargeNode = node.text.lines().size > 2 || node.text.length > 40
        if (isLargeNode) {
            val btnPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.parseColor("#555555")
                style = Paint.Style.FILL
            }
            val iconPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                textSize = 20f
                textAlign = Paint.Align.CENTER
            }
            val rollX = bounds.right - 20f
            val rollY = bounds.bottom - 20f
            canvas.drawCircle(rollX, rollY, 18f, btnPaint)
            val indicator = if (node.expanded) "▲" else "▼"
            canvas.drawText(indicator, rollX, rollY + 6f, iconPaint)
        }

        // Only draw children if not folded
        if (!node.folded) {
            for (child in node.children) {
                drawNode(canvas, child)
            }
        }
    }

    private fun hitTestControls(screenX: Float, screenY: Float): String? {
        val node = selectedNode ?: return null
        if (!node.isVisible()) return null
        val bounds = computeNodeBounds(node)
        val screenLeft = bounds.left * scale + offsetX
        val screenTop = bounds.top * scale + offsetY
        val screenRight = bounds.right * scale + offsetX
        val screenBottom = bounds.bottom * scale + offsetY
        val screenCenterY = (screenTop + screenBottom) / 2

        val targets = listOf(
            "⋯" to PointF(screenLeft + 20f, screenTop - 30f),
            "T" to PointF(screenRight - 20f, screenTop - 30f),
            "+" to PointF(screenLeft - 28f, screenCenterY),
            "*" to PointF((screenLeft + screenRight) / 2, screenBottom + 30f)
        )
        for ((label, pos) in targets) {
            if (hypot(screenX - pos.x, screenY - pos.y) < 35f) return label
        }
        if (node.children.isNotEmpty()) {
            val foldPos = PointF(screenRight + 28f, screenCenterY)
            if (hypot(screenX - foldPos.x, screenY - foldPos.y) < 35f) return "FOLD"
        }
        // Roll-up button hit test (works even if not selected)
        val isLarge = node.text.lines().size > 2 || node.text.length > 40
        if (isLarge) {
            val rollPos = PointF(screenRight - 20f, screenBottom - 20f)
            if (hypot(screenX - rollPos.x, screenY - rollPos.y) < 32f) return "ROLL"
        }
        return null
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        // Track stylus state
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
                val index = event.actionIndex
                if (isStylusEvent(event, index)) {
                    stylusActive = true
                    stylusPointerId = event.getPointerId(index)
                }
                // Second finger cancels single-finger drag and long-press
                if (event.pointerCount >= 2) {
                    isDraggingNode = false
                    longPressNode = null
                    currentStroke = null
                    isMultiTouch = true
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP, MotionEvent.ACTION_CANCEL -> {
                val index = event.actionIndex
                if (event.getPointerId(index) == stylusPointerId) {
                    stylusActive = false
                    stylusPointerId = -1
                }
            }
        }

        // Palm rejection: ignore non-stylus when stylus is active
        if (shouldRejectPalm(event)) return true

        scaleDetector.onTouchEvent(event)

        val x = (event.x - offsetX) / scale
        val y = (event.y - offsetY) / scale

        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                lastX = event.x
                lastY = event.y
                longPressStart = System.currentTimeMillis()

                // Check screen-space controls first
                val control = hitTestControls(event.x, event.y)
                if (control != null && selectedNode != null) {
                    when (control) {
                        "⋯" -> onNodeMenuRequested?.invoke(selectedNode!!)
                        "T" -> onEditTextRequested?.invoke()
                        "+" -> addChildToSelected()
                        "*" -> addSiblingToSelected()
                        "FOLD" -> {
                            selectedNode!!.folded = !selectedNode!!.folded
                            applyCurrentLayout(root)
                        }
                        "ROLL" -> {
                            selectedNode!!.expanded = !selectedNode!!.expanded
                            applyCurrentLayout(root)
                        }
                    }
                    return true
                }

                val hit = findNodeAt(x, y)
                if (hit == null && mode == Mode.SELECT) {
                    lassoMode = true
                    selectedNodes.clear()
                }
                longPressNode = hit

                if (mode == Mode.ANNOTATE) {
                    val anchor = selectedNode ?: root
                    if (!anchor.layerVisible) {
                        return true
                    }
                    val pressure = event.getPressure(0).coerceIn(0.1f, 1f)
                    val dynamicWidth = currentStrokeWidth * (0.4f + pressure * 1.2f)
                    currentStroke = Stroke(
                        color = currentStrokeColor,
                        width = dynamicWidth,
                        alpha = currentStrokeAlpha
                    )
                    currentStroke!!.points.add(PointF(x - anchor.x, y - anchor.y))
                    currentStroke!!.widths.add(dynamicWidth)
                    anchor.annotations.add(currentStroke!!)
                    undoStack.add(UndoAction("ADD_STROKE", anchor, currentStroke))
                } else if (mode == Mode.ERASER) {
                    val anchor = selectedNode ?: root
                    if (!anchor.layerVisible) return true
                    eraseAt(x, y)
                } else if (mode == Mode.HAND) {
                    isDraggingNode = false
                } else if (hit != null) {
                    selectedNode = hit
                    isDraggingNode = true
                    // Record start position for undo
                    undoStack.add(UndoAction("MOVE_NODE", hit, oldX = hit.x, oldY = hit.y))
                } else {
                    isDraggingNode = false
                }
                invalidate()
            }
            MotionEvent.ACTION_MOVE -> {
                // Multi-touch takes priority — let ScaleGestureDetector handle it
                if (scaleDetector.isInProgress || event.pointerCount >= 2) {
                    isDraggingNode = false
                    longPressNode = null
                    lastX = event.x
                    lastY = event.y
                    return true
                }

                // Cancel long-press if moved too much
                if (hypot(event.x - lastX, event.y - lastY) > 16f) {
                    longPressNode = null
                }

                if (mode == Mode.ANNOTATE && currentStroke != null) {
                    val anchor = selectedNode ?: root
                    val pressure = event.getPressure(0).coerceIn(0.1f, 1f)
                    val dynamicWidth = currentStrokeWidth * (0.4f + pressure * 1.2f)
                    currentStroke!!.points.add(PointF(x - anchor.x, y - anchor.y))
                    currentStroke!!.widths.add(dynamicWidth)
                    invalidate()
                } else if (mode == Mode.ERASER) {
                    eraseAt(x, y)
                    invalidate()
                } else if (mode == Mode.HAND || !isDraggingNode) {
                    offsetX += event.x - lastX
                    offsetY += event.y - lastY
                    lastX = event.x
                    lastY = event.y
                    invalidate()
                } else if (isDraggingNode && selectedNode != null) {
                    val dx = (event.x - lastX) / scale
                    val dy = (event.y - lastY) / scale
                    selectedNode!!.x += dx
                    selectedNode!!.y += dy
                    lastX = event.x
                    lastY = event.y
                    invalidate()
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                if (isDraggingNode && selectedNode != null && selectedNode != root) {
                    val dropTarget = findNodeAt(x, y)
                    val dragged = selectedNode!!
                    if (dropTarget != null && dropTarget != dragged && !isDescendant(dragged, dropTarget)) {
                        // Reparent
                        dragged.parent?.removeChild(dragged)
                        dropTarget.addChild(dragged)
                        applyCurrentLayout(root)
                    } else if (dropTarget == null) {
                        // Reorder among siblings by Y position
                        val parent = dragged.parent
                        if (parent != null) {
                            parent.children.remove(dragged)
                            val insertAt = parent.children.indexOfFirst { it.y > dragged.y }.let { if (it < 0) parent.children.size else it }
                            parent.children.add(insertAt, dragged)
                            applyCurrentLayout(root)
                        }
                    }
                }
                if (linkPickMode && linkPickSource != null) {
                    val target = findNodeAt(x, y)
                    if (target != null && target != linkPickSource) {
                        linkPickSource!!.softEdges.add(SoftEdge(linkPickSource!!.id, target.id))
                        android.widget.Toast.makeText(context, "Linked to ${target.text}", android.widget.Toast.LENGTH_SHORT).show()
                    }
                    linkPickMode = false
                    linkPickSource = null
                    invalidate()
                    return true
                }
                val duration = System.currentTimeMillis() - longPressStart
                if (duration > 400 && longPressNode != null && mode != Mode.ANNOTATE) {
                    onNodeMenuRequested?.invoke(longPressNode!!)
                }
                isDraggingNode = false
                currentStroke = null
                longPressNode = null
            }
        }
        return true
    }

    private fun isDescendant(possibleAncestor: Node, node: Node): Boolean {
        var p = node.parent
        while (p != null) {
            if (p == possibleAncestor) return true
            p = p.parent
        }
        return false
    }

    private fun findNodeAt(wx: Float, wy: Float): Node? = findNodeRecursive(root, wx, wy)

    private fun findNodeRecursive(node: Node, wx: Float, wy: Float): Node? {
        if (!node.isVisible()) return null
        val bounds = computeNodeBounds(node)
        if (bounds.contains(wx, wy)) return node
        for (child in node.children) {
            val hit = findNodeRecursive(child, wx, wy)
            if (hit != null) return hit
        }
        return null
    }

    var onEditTextRequested: (() -> Unit)? = null

    private var currentLayout: String = "hierarchical"
    private val layoutAnimator = android.animation.ValueAnimator.ofFloat(0f, 1f).apply {
        duration = 280
        addUpdateListener {
            val t = it.animatedValue as Float
            for ((_, triple) in layoutTargets) {
                val node = triple.first
                val start = triple.second
                val target = triple.third
                node.x = start.x + (target.x - start.x) * t
                node.y = start.y + (target.y - start.y) * t
            }
            invalidate()
        }
        addListener(object : android.animation.AnimatorListenerAdapter() {
            override fun onAnimationEnd(animation: android.animation.Animator) {
                layoutTargets.clear()
            }
        })
    }
    private val layoutTargets = mutableMapOf<Long, Triple<Node, PointF, PointF>>() // id -> (node, start, target)

    private fun animateToTargets(targets: Map<Long, Pair<Node, PointF>>) {
        layoutTargets.clear()
        for ((id, pair) in targets) {
            layoutTargets[id] = Triple(pair.first, PointF(pair.first.x, pair.first.y), pair.second)
        }
        layoutAnimator.cancel()
        layoutAnimator.start()
    }

    private fun applyCurrentLayout(start: Node? = null) {
        when (currentLayout) {
            "radial" -> layoutRadial(start)
            "force" -> layoutForceDirected(start)
            "spectral" -> layoutSpectral(start)
            else -> layoutHierarchical(start)
        }
    }

    fun addSiblingToSelected() {
        val node = selectedNode ?: return
        val parent = node.parent ?: return
        val sibling = Node(
            text = "New",
            x = node.x,
            y = node.y + 100f,
            borderColor = 0xFF4CAF50.toInt()
        )
        parent.insertChildAfter(node, sibling)
        selectedNode = sibling
        applyCurrentLayout(root)
    }

    fun addChildToSelected() {
        val parent = selectedNode ?: root
        val child = Node(
            text = "New",
            x = parent.x + 220f,
            y = parent.y + (if (parent.children.size % 2 == 0) 80f else -80f),
            borderColor = 0xFF4CAF50.toInt()
        )
        parent.addChild(child)
        selectedNode = child
        applyCurrentLayout(root)
    }

    fun toggleFoldSelected() {
        selectedNode?.let {
            it.folded = !it.folded
            applyCurrentLayout(root)
        }
    }

    private fun eraseAt(wx: Float, wy: Float) {
        val node = selectedNode ?: root
        val localX = wx - node.x
        val localY = wy - node.y
        val toRemove = mutableListOf<Stroke>()
        for (stroke in node.annotations) {
            for (pt in stroke.points) {
                if (hypot(pt.x - localX, pt.y - localY) < 30f) {
                    toRemove.add(stroke)
                    break
                }
            }
        }
        for (s in toRemove) {
            node.annotations.remove(s)
            undoStack.add(UndoAction("REMOVE_STROKE", node, s))
        }
    }

    fun undo() {
        if (undoStack.isEmpty()) return
        val action = undoStack.removeAt(undoStack.lastIndex)
        when (action.type) {
            "ADD_STROKE" -> action.node.annotations.remove(action.stroke)
            "REMOVE_STROKE" -> action.stroke?.let { action.node.annotations.add(it) }
            "MOVE_NODE" -> {
                action.node.x = action.oldX
                action.node.y = action.oldY
            }
        }
        invalidate()
    }

    fun toggleLayerVisibility(node: Node) {
        node.layerVisible = !node.layerVisible
        invalidate()
    }

    fun layoutHierarchical(start: Node? = null) {
        val node = start ?: root
        node.layout = "hierarchical"
        currentLayout = "hierarchical"
        val targets = mutableMapOf<Long, Pair<Node, PointF>>()
        computeHierarchical(node, node.x, node.y, 320f, 130f, targets)
        animateToTargets(targets)
    }

    private fun effectiveLayout(node: Node): String {
        if (node.layout != "default") return node.layout
        var p = node.parent
        while (p != null) {
            if (p.layout != "default") return p.layout
            p = p.parent
        }
        return "hierarchical"
    }

    private fun computeHierarchical(node: Node, x: Float, y: Float, hGap: Float, vGap: Float, targets: MutableMap<Long, Pair<Node, PointF>>) {
        targets[node.id] = node to PointF(x, y)
        if (node.folded || node.children.isEmpty()) return

        val children = node.children.filter { effectiveLayout(it) == "hierarchical" }
        if (children.isEmpty()) return

        val heights = children.map { subtreeHeight(it, vGap) }
        val total = heights.sum()
        var childY = y - total / 2f
        for ((i, child) in children.withIndex()) {
            val h = heights[i]
            val cy = childY + h / 2f
            computeHierarchical(child, x + hGap, cy, hGap, vGap, targets)
            childY += h
        }
    }

    private fun subtreeHeight(node: Node, vGap: Float): Float {
        // Account for expanded large nodes needing more vertical space
        val base = if (node.expanded && (node.text.lines().size > 3 || node.text.length > 60)) vGap * 2.2f else vGap
        if (node.folded || node.children.isEmpty()) return base
        var sum = 0f
        for (c in node.children) {
            sum += subtreeHeight(c, vGap)
        }
        return max(sum, base)
    }

    fun layoutSpectral(start: Node? = null) {
        val node = start ?: root
        if (start == null) node.layout = "spectral"
        else start.layout = "spectral"
        val nodes = mutableListOf<Node>()
        collectNodesSafe(node, nodes, mutableSetOf<Long>())
        val n = nodes.size
        if (n < 2) return

        // Distance-based spectral-style placement: use graph distances for spread
        val dist = Array(n) { IntArray(n) { 999 } }
        for (i in nodes.indices) dist[i][i] = 0
        for (i in nodes.indices) {
            val u = nodes[i]
            for (j in nodes.indices) {
                if (i == j) continue
                val v = nodes[j]
                if (u.children.contains(v) || v.children.contains(u) || u.parent == v || v.parent == u) {
                    dist[i][j] = 1
                }
            }
        }
        // Floyd-Warshall for shortest paths
        for (k in 0 until n) {
            for (i in 0 until n) {
                for (j in 0 until n) {
                    if (dist[i][k] + dist[k][j] < dist[i][j]) {
                        dist[i][j] = dist[i][k] + dist[k][j]
                    }
                }
            }
        }

        // Place nodes on a circle scaled by average distance from root, with angular separation
        val rootIdx = nodes.indexOf(node)
        val spread = 200f
        for (i in nodes.indices) {
            if (i == rootIdx) continue
            val d = dist[rootIdx][i].toFloat().coerceAtMost(6f)
            val angle = (i.toFloat() / n) * 2f * Math.PI.toFloat()
            nodes[i].x = node.x + kotlin.math.cos(angle) * d * spread * 0.6f
            nodes[i].y = node.y + kotlin.math.sin(angle) * d * spread * 0.6f
        }
        invalidate()
    }

    fun layoutForceDirected(start: Node? = null) {
        val node = start ?: root
        if (start == null) node.layout = "force"
        else start.layout = "force"
        val nodes = mutableListOf<Node>()
        val seen = mutableSetOf<Long>()
        collectNodesSafe(node, nodes, seen)
        if (nodes.size < 2) {
            invalidate()
            return
        }

        // Approximate node radii so edges clear boundaries
        val radii = nodes.associate { n ->
            val tw = textPaint.measureText(n.text)
            val w = maxOf(tw + 48f, 100f)
            val h = 40f + 36f
            n.id to (kotlin.math.sqrt(w * w + h * h) / 2f + 12f)
        }

        val starts = nodes.associate { it.id to PointF(it.x, it.y) }

        // Stronger global repulsion + springs that respect node sizes
        val baseLen = 60f
        val repulsionK = 18000f
        val springK = 0.14f
        val iterations = 70

        for (step in 0 until iterations) {
            for (n in nodes) {
                if (n == node) continue
                var fx = 0f
                var fy = 0f
                val rN = radii[n.id] ?: 50f

                // Repulsion from every other node, scaled by combined radii
                for (other in nodes) {
                    if (other == n) continue
                    val rO = radii[other.id] ?: 50f
                    val minDist = rN + rO + 30f
                    var dx = n.x - other.x
                    var dy = n.y - other.y
                    var distSq = dx * dx + dy * dy
                    if (distSq < minDist * minDist * 0.25f) {
                        dx = minDist * 0.5f
                        dy = minDist * 0.5f
                        distSq = dx * dx + dy * dy
                    }
                    val dist = kotlin.math.sqrt(distSq)
                    val force = repulsionK / distSq
                    fx += (dx / dist) * force
                    fy += (dy / dist) * force
                }

                // Spring to parent: ideal length clears both radii + extra room
                n.parent?.let { p ->
                    if (seen.contains(p.id)) {
                        val rP = radii[p.id] ?: 50f
                        val ideal = baseLen + rN + rP + (if (p == node) 40f else 10f)
                        val dx = p.x - n.x
                        val dy = p.y - n.y
                        val dist = kotlin.math.sqrt((dx * dx + dy * dy).coerceAtLeast(1f))
                        val pull = (dist - ideal) * springK
                        fx += (dx / dist) * pull
                        fy += (dy / dist) * pull
                    }
                }

                // Mild spring to children
                for (child in n.children) {
                    if (!seen.contains(child.id)) continue
                    val rC = radii[child.id] ?: 50f
                    val ideal = baseLen + rN + rC + 10f
                    val dx = child.x - n.x
                    val dy = child.y - n.y
                    val dist = kotlin.math.sqrt((dx * dx + dy * dy).coerceAtLeast(1f))
                    val pull = (dist - ideal) * (springK * 0.35f)
                    fx += (dx / dist) * pull
                    fy += (dy / dist) * pull
                }

                val damp = 0.82f
                n.x += (fx * damp).coerceIn(-40f, 40f)
                n.y += (fy * damp).coerceIn(-40f, 40f)
            }
        }

        val targets = mutableMapOf<Long, Pair<Node, PointF>>()
        for (n in nodes) {
            targets[n.id] = n to PointF(n.x, n.y)
            val start = starts[n.id]
            if (start != null) {
                n.x = start.x
                n.y = start.y
            }
        }
        animateToTargets(targets)
    }

    private fun collectNodesSafe(node: Node, list: MutableList<Node>, seen: MutableSet<Long>) {
        if (!seen.add(node.id) || list.size > 100) return
        list.add(node)
        if (!node.folded) {
            for (child in node.children) {
                collectNodesSafe(child, list, seen)
            }
        }
    }

    fun layoutRadial(start: Node? = null) {
        val node = start ?: root
        if (start == null) node.layout = "radial"
        else start.layout = "radial"
        val targets = mutableMapOf<Long, Pair<Node, PointF>>()
        computeRadial(node, node.x, node.y, 0f, 360f, 180f, targets)
        animateToTargets(targets)
    }

    private fun computeRadial(node: Node, cx: Float, cy: Float, startAngle: Float, sweep: Float, radius: Float, targets: MutableMap<Long, Pair<Node, PointF>>) {
        targets[node.id] = node to PointF(node.x, node.y)
        if (node.children.isEmpty() || node.folded) return
        val angleStep = sweep / node.children.size
        var angle = startAngle - sweep / 2f + angleStep / 2f
        for (child in node.children) {
            val rad = Math.toRadians(angle.toDouble())
            val nx = cx + (radius * kotlin.math.cos(rad)).toFloat()
            val ny = cy + (radius * kotlin.math.sin(rad)).toFloat()
            targets[child.id] = child to PointF(nx, ny)
            computeRadial(child, nx, ny, angle, angleStep * 0.8f, radius * 0.7f, targets)
            angle += angleStep
        }
    }

    fun changeMode(m: Mode) {
        mode = m
    }

    private var lastFocalX = 0f
    private var lastFocalY = 0f
    private var isMultiTouch = false

    private inner class ScaleListener : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
            lastFocalX = detector.focusX
            lastFocalY = detector.focusY
            isMultiTouch = true
            return true
        }

        override fun onScale(detector: ScaleGestureDetector): Boolean {
            scale *= detector.scaleFactor
            scale = max(0.3f, min(scale, 3f))

            // Two-finger pan while pinching
            val dx = detector.focusX - lastFocalX
            val dy = detector.focusY - lastFocalY
            offsetX += dx
            offsetY += dy
            lastFocalX = detector.focusX
            lastFocalY = detector.focusY

            invalidate()
            return true
        }

        override fun onScaleEnd(detector: ScaleGestureDetector) {
            isMultiTouch = false
        }
    }
}
