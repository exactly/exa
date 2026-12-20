internal import ExpoAppIntents
internal import ExpoModulesCore

final class AppIntentsSetup: Module {
  public func definition() -> ExpoModulesCore.ModuleDefinition {
    Name("AppIntentsSetup")

    OnCreate {
      AppIntentDonationRegistry.shared.register("payWithQR", as: PayWithQRIntent.self)
    }
  }
}
