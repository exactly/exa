package app.exactly

import android.app.Activity
import android.app.Application
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowManager
import android.view.inspector.WindowInspector
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.CopyOnWriteArraySet

class Privacy : Module() {
  private val application
    get() = (appContext.reactContext ?: throw Exceptions.ReactContextLost()).applicationContext as Application
  private val visible = CopyOnWriteArraySet<Activity>()
  private val covers = mutableMapOf<View, ColorDrawable>()
  private val observed = mutableSetOf<View>()
  private val secured = mutableSetOf<Activity>()
  private val handler = Handler(Looper.getMainLooper())
  private var enabled = false
  private var ready = true
  private var resumed: Activity? = null
  private var left = 0L

  @Volatile private var excused = false
  private val hide = Runnable {
    resumed?.let { if (enabled && !excused && !it.isInMultiWindowMode) cover(it) }
  }
  private val listener = ViewTreeObserver.OnWindowFocusChangeListener {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val windows = WindowInspector.getGlobalWindowViews()
      observed.retainAll(windows.toSet())
      windows.forEach(::observe)
      handler.removeCallbacks(hide)
      if (windows.none(View::hasWindowFocus)) {
        handler.postDelayed(hide, 250)
      } else if (ready) {
        uncover()
      }
    }
  }
  private val callbacks = object : Application.ActivityLifecycleCallbacks {
    override fun onActivityStarted(activity: Activity) {
      if (visible.isEmpty()) sendEvent("enter", mapOf("away" to (SystemClock.elapsedRealtime() - left).toDouble()))
      visible.add(activity)
    }

    override fun onActivityStopped(activity: Activity) {
      visible.remove(activity)
      if (visible.isNotEmpty() || activity.isChangingConfigurations) return
      if (enabled) {
        ready = false
        appContext.currentActivity?.let(::cover)
      }
      left = SystemClock.elapsedRealtime()
      sendEvent("leave")
    }

    override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit

    override fun onActivityResumed(activity: Activity) {
      visible.add(activity)
      resumed = activity
      observe(activity.window.decorView)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) activity.setRecentsScreenshotEnabled(!enabled)
      if (secured.remove(activity)) secure(activity, false)
    }

    override fun onActivityPaused(activity: Activity) {
      if (resumed == activity) resumed = null
      if (enabled && activity.window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE == 0) {
        secured.add(activity)
        secure(activity, true)
      }
    }

    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit

    override fun onActivityDestroyed(activity: Activity) {
      secured.remove(activity)
    }
  }

  override fun definition() = ModuleDefinition {
    Name("Privacy")

    Events("enter", "leave")

    OnCreate {
      application.registerActivityLifecycleCallbacks(callbacks)
      appContext.currentActivity?.let { activity ->
        visible.add(activity)
        resumed = activity
        handler.post { observe(activity.window.decorView) }
      }
    }

    OnDestroy {
      application.unregisterActivityLifecycleCallbacks(callbacks)
      handler.post {
        handler.removeCallbacks(hide)
        for (view in observed) view.viewTreeObserver.removeOnWindowFocusChangeListener(listener)
        for (activity in secured) secure(activity, false)
        uncover()
      }
    }

    AsyncFunction("protect") { enabled: Boolean ->
      this@Privacy.enabled = enabled
      if (!enabled) {
        ready = true
        uncover()
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        appContext.currentActivity?.setRecentsScreenshotEnabled(!enabled) // cspell:ignore recents
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("reveal") {
      ready = true
      uncover(200)
    }.runOnQueue(Queues.MAIN)

    Function("excuse") { excused: Boolean ->
      this@Privacy.excused = excused
    }
  }

  private fun windows(activity: Activity) =
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      listOf(activity.window.decorView)
    } else {
      val token = activity.window.attributes.token
      WindowInspector.getGlobalWindowViews().filter {
        (it.layoutParams as? WindowManager.LayoutParams)?.token == token
      }
    }

  private fun observe(view: View) {
    if (observed.add(view)) view.viewTreeObserver.addOnWindowFocusChangeListener(listener)
  }

  private fun secure(activity: Activity, secured: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
    val flag = WindowManager.LayoutParams.FLAG_SECURE
    activity.window.setFlags(if (secured) flag else 0, flag)
    for (view in windows(activity) - activity.window.decorView) {
      val parameters = view.layoutParams as? WindowManager.LayoutParams ?: continue
      parameters.flags = if (secured) parameters.flags or flag else parameters.flags and flag.inv()
      activity.windowManager.updateViewLayout(view, parameters)
    }
  }

  private fun cover(activity: Activity) {
    val color = activity.getColor(
      activity.resources.getIdentifier("splashscreen_background", "color", activity.packageName), // cspell:ignore splashscreen
    )
    for (view in windows(activity) - covers.keys) {
      val cover = ColorDrawable(color).apply { setBounds(0, 0, 10_000, 10_000) }
      view.overlay.add(cover)
      covers[view] = cover
    }
  }

  private fun uncover(delay: Long = 0) {
    val shown = covers.toMap()
    covers.clear()
    handler.postDelayed({
      for ((view, cover) in shown) view.overlay.remove(cover)
    }, delay)
  }
}
