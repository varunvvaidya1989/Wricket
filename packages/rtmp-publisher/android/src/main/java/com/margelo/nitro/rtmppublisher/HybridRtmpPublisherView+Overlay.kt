package com.margelo.nitro.rtmppublisher

// SportStage fork: image overlay drawn into the encoded frames.
//
// RootEncoder's `ImageObjectFilterRender` draws a bitmap at a position/scale
// given in percent of the frame. Notes from the RootEncoder 2.6.1 source:
// - `TextureLoader.load` recycles the bitmap it was given after upload, so we
//   keep our own immutable copy (`overlayBitmap`) and hand the filter a fresh
//   copy each time (also needed to re-attach after a preview restart).
// - Filter add/remove go through `OpenGlView.filterQueue` (safe from any
//   thread). `setImage/setScale/setPosition` write fields read by the GL thread
//   without locking; we set scale/position before the filter is added and only
//   swap the image afterwards (benign race: one frame may show the old image).
// - `stopPreview` tears down the GL pipeline and every filter, so
//   `startPreviewInternal` calls `applyOverlay()` again.

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Log
import com.pedro.encoder.input.gl.render.filters.`object`.ImageObjectFilterRender
import java.io.File
import java.util.concurrent.Executors

internal class OverlaySpec(
  val bitmap: Bitmap,
  val x: Float,
  val y: Float,
  val width: Float,
  val height: Float,
)

private fun clampPercent(v: Double): Float =
  if (!v.isFinite()) 0f else v.coerceIn(0.0, 100.0).toFloat()

private fun stripFileScheme(path: String): String =
  if (path.startsWith("file://")) path.removePrefix("file://") else path

// Null once the view is dropped: no executor is (re)created after releaseOverlay.
internal fun HybridRtmpPublisherView.overlayExecutorOrCreate(): java.util.concurrent.ExecutorService? =
  synchronized(overlayLock) {
    if (overlayDisposed) return@synchronized null
    overlayExecutor ?: Executors.newSingleThreadExecutor { r ->
      Thread(r, "rtmp-overlay-decode").apply { isDaemon = true }
    }.also { overlayExecutor = it }
  }

internal fun HybridRtmpPublisherView.setOverlayImpl(
  path: String,
  x: Double,
  y: Double,
  width: Double,
  height: Double,
) {
  val filePath = stripFileScheme(path)
  if (filePath.isBlank()) {
    Log.w(TAG, "setOverlay ignored — empty path")
    return
  }
  val px = clampPercent(x)
  val py = clampPercent(y)
  val pw = clampPercent(width)
  val ph = clampPercent(height)
  if (pw <= 0f || ph <= 0f) {
    Log.w(TAG, "setOverlay ignored — empty rect")
    return
  }
  val generation = overlayGeneration.incrementAndGet()
  val executor = overlayExecutorOrCreate() ?: return
  val task = Runnable {
    val file = File(filePath)
    val decoded = try {
      BitmapFactory.decodeFile(file.absolutePath)
    } catch (e: Throwable) {
      Log.w(TAG, "setOverlay decode failed: ${e.javaClass.simpleName}")
      null
    }
    deleteIfInCache(file)
    if (decoded == null) {
      Log.w(TAG, "setOverlay ignored — could not decode image")
      return@Runnable
    }
    val owned = if (decoded.config == Bitmap.Config.ARGB_8888 && !decoded.isMutable) {
      decoded
    } else {
      decoded.copy(Bitmap.Config.ARGB_8888, false).also { decoded.recycle() }
    }
    // Latest call wins: drop the result if a newer setOverlay/clearOverlay ran.
    if (overlayGeneration.get() != generation) {
      owned.recycle()
      return@Runnable
    }
    mainHandler.post {
      if (overlayGeneration.get() != generation) {
        owned.recycle()
        return@post
      }
      val previous: Bitmap? = synchronized(overlayLock) {
        val old = overlaySpec?.bitmap
        overlaySpec = OverlaySpec(owned, px, py, pw, ph)
        old
      }
      applyOverlay()
      // Safe: applyOverlay hands the filter a copy, never our bitmap.
      if (previous != null && previous !== owned) previous.recycle()
    }
  }
  try {
    executor.execute(task)
  } catch (e: java.util.concurrent.RejectedExecutionException) {
    // Shut down by releaseOverlay (view dropped) meanwhile: drop the update.
    Log.w(TAG, "setOverlay dropped — publisher released")
  }
}

internal fun HybridRtmpPublisherView.clearOverlayImpl() {
  overlayGeneration.incrementAndGet()
  mainHandler.post {
    val previous: Bitmap? = synchronized(overlayLock) {
      val old = overlaySpec?.bitmap
      overlaySpec = null
      old
    }
    applyOverlay()
    previous?.recycle()
  }
}

// Make the GL pipeline match `overlaySpec`. Idempotent; safe before preview is
// up (glInterface throws → swallowed by `safe`, re-applied by
// startPreviewInternal). Call on the main thread.
internal fun HybridRtmpPublisherView.applyOverlay() {
  safe("applyOverlay") {
    synchronized(overlayLock) {
      val spec = overlaySpec
      if (spec == null) {
        overlayFilter?.let { camera.glInterface.removeFilter(it) }
        overlayFilter = null
        return@safe
      }
      if (spec.bitmap.isRecycled) return@safe
      // GL pipeline not up: startPreviewInternal re-applies once it is, so a
      // queued add can never double up with that one.
      if (!camera.isOnPreview) return@safe
      val copy = spec.bitmap.copy(Bitmap.Config.ARGB_8888, false) ?: return@safe
      val existing = overlayFilter
      if (existing == null) {
        val filter = ImageObjectFilterRender()
        filter.setImage(copy)
        filter.setScale(spec.width, spec.height)
        filter.setPosition(spec.x, spec.y)
        // Appended after the beauty filter (which is inserted at index 0), so
        // the score graphic is never smoothed/whitened.
        camera.glInterface.addFilter(filter)
        overlayFilter = filter
      } else {
        existing.setScale(spec.width, spec.height)
        existing.setPosition(spec.x, spec.y)
        existing.setImage(copy)
      }
    }
  }
}

// GL pipeline torn down (stopPreview): forget the live filter, keep the spec.
internal fun HybridRtmpPublisherView.onOverlayPreviewStopped() {
  synchronized(overlayLock) { overlayFilter = null }
}

internal fun HybridRtmpPublisherView.releaseOverlay() {
  overlayGeneration.incrementAndGet()
  val executor = synchronized(overlayLock) {
    overlayDisposed = true
    overlayFilter = null
    overlaySpec?.bitmap?.recycle()
    overlaySpec = null
    val e = overlayExecutor
    overlayExecutor = null
    e
  }
  executor?.shutdown()
}

// Only delete files we know are temporary captures in our own cache dir.
private fun HybridRtmpPublisherView.deleteIfInCache(file: File) {
  safe("overlay/deleteTemp") {
    val cache = context.cacheDir.canonicalPath + File.separator
    if (file.canonicalPath.startsWith(cache)) file.delete()
  }
}
