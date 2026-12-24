import AppIntents
internal import ExpoAppIntents

struct PayWithQRIntent: AppIntent {
  static let title: LocalizedStringResource = "Pay with QR"
  static let openAppWhenRun: Bool = true

  @MainActor
  func perform() async throws -> some IntentResult {
    await AppIntentDispatcher.shared.dispatch(name: "payWithQR")
    return .result()
  }
}

extension PayWithQRIntent: DonatableAppIntent {}
