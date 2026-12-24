package com.example.mindmap

import android.graphics.Path
import android.graphics.PointF
import android.graphics.RectF

data class Stroke(
    val points: MutableList<PointF> = mutableListOf(),
    val widths: MutableList<Float> = mutableListOf(),
    val color: Int = 0xFF00FF00.toInt(),
    val width: Float = 4f,
    val alpha: Int = 255
) {
    fun toPath(): Path {
        val path = Path()
        if (points.isEmpty()) return path
        path.moveTo(points[0].x, points[0].y)
        for (i in 1 until points.size) {
            path.lineTo(points[i].x, points[i].y)
        }
        return path
    }
}

enum class TaskState { NONE, OPEN, IN_PROGRESS, DONE }

data class SoftEdge(
    val fromId: Long,
    val toId: Long,
    var color: Int = 0xFFFFC107.toInt() // amber
)

data class Cloud(
    val rootId: Long,
    var color: Int = 0xFF4FC3F7.toInt()
)

data class Node(
    val id: Long = nextId(),
    var text: String = "New",          // plain/HTML content
    var html: String = "",             // preferred HTML storage
    var x: Float = 0f,
    var y: Float = 0f,
    val parents: MutableList<Node> = mutableListOf(),
    val children: MutableList<Node> = mutableListOf(),
    var folded: Boolean = false,
    var layerVisible: Boolean = true,
    var borderColor: Int = 0xFF4CAF50.toInt(),
    var layout: String = "default",
    var expanded: Boolean = false,
    var taskState: TaskState = TaskState.NONE,
    var priority: Int = 0,             // 0 = none, 1-5
    var startTime: Long = 0L,
    var endTime: Long = 0L,
    val annotations: MutableList<Stroke> = mutableListOf(),
    val notes: MutableList<Stroke> = mutableListOf(),
    val softEdges: MutableList<SoftEdge> = mutableListOf(),
    var cloud: Cloud? = null
) {
    companion object {
        private var counter = 1L
        fun nextId(): Long = counter++
    }

    // Convenience single-parent view for existing code
    var parent: Node?
        get() = parents.firstOrNull()
        set(value) {
            parents.clear()
            if (value != null) parents.add(value)
        }

    fun isVisible(): Boolean {
        var p = parent
        while (p != null) {
            if (p.folded) return false
            p = p.parent
        }
        return true
    }

    fun addChild(child: Node) {
        if (!children.contains(child)) {
            children.add(child)
        }
        if (!child.parents.contains(this)) {
            child.parents.add(this)
        }
    }

    fun insertChildAfter(after: Node, child: Node) {
        val idx = children.indexOf(after)
        if (idx >= 0) children.add(idx + 1, child) else children.add(child)
        if (!child.parents.contains(this)) child.parents.add(this)
    }

    fun removeChild(child: Node) {
        children.remove(child)
        child.parents.remove(this)
    }

    fun computedTaskState(): TaskState {
        if (taskState == TaskState.DONE) return TaskState.DONE
        if (children.isEmpty()) return taskState
        val childStates = children.map { it.computedTaskState() }
        val anyDone = childStates.any { it == TaskState.DONE }
        val anyOpen = childStates.any { it == TaskState.OPEN || it == TaskState.IN_PROGRESS }
        return when {
            anyDone && anyOpen -> TaskState.IN_PROGRESS
            childStates.all { it == TaskState.DONE } -> TaskState.DONE
            anyOpen -> TaskState.IN_PROGRESS
            else -> taskState
        }
    }

    fun getBounds(textWidth: Float, lineCount: Int = 1): RectF {
        val w = maxOf(textWidth + 48f, 100f)
        val h = 40f + lineCount * 36f
        return RectF(x - w / 2, y - h / 2, x + w / 2, y + h / 2)
    }
}
