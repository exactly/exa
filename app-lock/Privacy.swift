internal import ExpoModulesCore
import UIKit

final class Privacy: Module {
  private var cover: UIWindow?
  private var enabled = false
  private var excused = false
  private var ready = false
  private var observer: NSObjectProtocol?

  public func definition() -> ExpoModulesCore.ModuleDefinition {
    Name("Privacy")

    Events("enter", "leave")

    OnCreate {
      self.observer = NotificationCenter.default.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        guard let self, !self.excused, self.cover == nil else { return }
        self.ready = true
        self.show()
      }
    }

    OnDestroy {
      if let observer = self.observer { NotificationCenter.default.removeObserver(observer) }
      DispatchQueue.main.async { self.hide() }
    }

    AsyncFunction("protect") { (enabled: Bool) in
      self.enabled = enabled
      if !enabled { self.hide() }
    }.runOnQueue(.main)

    AsyncFunction("reveal") {
      self.ready = true
      if UIApplication.shared.applicationState == .active { self.hide() }
    }.runOnQueue(.main)

    Function("excuse") { (excused: Bool) in
      self.excused = excused
    }

    OnAppEntersBackground {
      self.ready = false
      self.show()
      self.sendEvent("leave")
    }

    OnAppBecomesActive {
      if self.ready { self.hide() }
    }
  }

  private func show() {
    guard enabled, cover == nil, let scene = SceneGeometry.windowScene() else { return }
    let window = UIWindow(windowScene: scene)
    window.rootViewController = UIStoryboard(name: "SplashScreen", bundle: nil).instantiateInitialViewController()
    window.windowLevel = .alert + 1
    window.accessibilityViewIsModal = true
    window.isHidden = false
    cover = window
  }

  private func hide() {
    guard let window = cover else { return }
    cover = nil
    UIView.animate(withDuration: 0.2, animations: { window.alpha = 0 }, completion: { _ in window.isHidden = true })
  }
}
