package com.example.mindmap

import kotlin.math.hypot

/**
 * Simple 2D quadtree for Barnes-Hut force approximation.
 * Nodes store a point; internal nodes store center-of-mass and total mass.
 */
class Quadtree(
    private val x0: Float,
    private val y0: Float,
    private val x1: Float,
    private val y1: Float,
    private val capacity: Int = 1,
    private val depth: Int = 0,
    private val maxDepth: Int = 12
) {
    private var node: Node? = null
    private val points = mutableListOf<Point>()
    private var divided = false
    private var nw: Quadtree? = null
    private var ne: Quadtree? = null
    private var sw: Quadtree? = null
    private var se: Quadtree? = null

    // Center of mass (updated when used for Barnes-Hut)
    var mass: Float = 0f
    var comX: Float = 0f
    var comY: Float = 0f

    data class Point(val x: Float, val y: Float, val payload: Any? = null)

    fun insert(p: Point): Boolean {
        if (p.x < x0 || p.x > x1 || p.y < y0 || p.y > y1) return false

        if (!divided && (points.size < capacity || depth >= maxDepth)) {
            points.add(p)
            return true
        }

        if (!divided) subdivide()

        // Guard against zero-size cells
        if (x1 - x0 < 0.5f || y1 - y0 < 0.5f) {
            points.add(p)
            return true
        }

        return nw!!.insert(p) || ne!!.insert(p) || sw!!.insert(p) || se!!.insert(p)
    }

    private fun subdivide() {
        val mx = (x0 + x1) / 2f
        val my = (y0 + y1) / 2f
        nw = Quadtree(x0, y0, mx, my, capacity, depth + 1, maxDepth)
        ne = Quadtree(mx, y0, x1, my, capacity, depth + 1, maxDepth)
        sw = Quadtree(x0, my, mx, y1, capacity, depth + 1, maxDepth)
        se = Quadtree(mx, my, x1, y1, capacity, depth + 1, maxDepth)
        divided = true

        // Reinsert existing points
        for (p in points) {
            nw!!.insert(p) || ne!!.insert(p) || sw!!.insert(p) || se!!.insert(p)
        }
        points.clear()
    }

    /** Compute center of mass bottom-up (call after all inserts). */
    fun computeMass() {
        mass = 0f
        comX = 0f
        comY = 0f

        if (divided) {
            nw?.computeMass()
            ne?.computeMass()
            sw?.computeMass()
            se?.computeMass()
            for (child in listOf(nw, ne, sw, se)) {
                if (child != null && child.mass > 0f) {
                    comX += child.comX * child.mass
                    comY += child.comY * child.mass
                    mass += child.mass
                }
            }
            if (mass > 0f) {
                comX /= mass
                comY /= mass
            }
        } else {
            for (p in points) {
                mass += 1f
                comX += p.x
                comY += p.y
            }
            if (mass > 0f) {
                comX /= mass
                comY /= mass
            }
        }
    }

    /**
     * Barnes-Hut force estimate.
     * Calls [onForce] with (dx, dy, mass) for each approximated body.
     * theta: opening angle (higher = coarser/faster).
     */
    fun accumulateForce(
        px: Float,
        py: Float,
        theta: Float,
        onForce: (dx: Float, dy: Float, mass: Float) -> Unit
    ) {
        if (mass <= 0f) return

        val dx = comX - px
        val dy = comY - py
        val dist = hypot(dx, dy)
        val width = x1 - x0

        // Approximate if far enough or leaf
        if (!divided || (dist > 1e-4f && width / dist < theta)) {
            if (dist > 1e-4f) {
                onForce(dx, dy, mass)
            }
            return
        }

        // Otherwise recurse
        nw?.accumulateForce(px, py, theta, onForce)
        ne?.accumulateForce(px, py, theta, onForce)
        sw?.accumulateForce(px, py, theta, onForce)
        se?.accumulateForce(px, py, theta, onForce)
    }

    fun clear() {
        points.clear()
        mass = 0f
        comX = 0f
        comY = 0f
        divided = false
        nw = null
        ne = null
        sw = null
        se = null
    }
}
