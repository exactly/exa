internal import ExpoModulesCore
import MeaPushProvisioning

final class Tokenization: Module {
  public func definition() -> ExpoModulesCore.ModuleDefinition {
    Name("Tokenization")

    AsyncFunction("start") { (id: String, secret: String) async throws -> [String: String] in
      let data = try await MeaPushProvisioning.initializeOemTokenization(
        MppCardDataParameters(cardId: id, cardSecret: secret))
      return ["identifier": data.primaryAccountIdentifier, "receipt": data.tokenizationReceipt]
        .compactMapValues { $0 }
    }

    AsyncFunction("finish") {
      (receipt: String, certificates: [String], nonce: String, signature: String) async throws -> [String: String] in
      let request = try await MeaPushProvisioning.completeOemTokenization(
        MppCompleteOemTokenizationData(
          tokenizationReceipt: receipt, certificates: certificates.compactMap { Data(base64Encoded: $0) },
          nonce: Data(base64Encoded: nonce) ?? Data(), nonceSignature: Data(base64Encoded: signature) ?? Data())
      ).addPaymentPassRequest
      return [
        "activationData": request?.activationData, "encryptedPassData": request?.encryptedPassData,
        "ephemeralPublicKey": request?.ephemeralPublicKey,
      ].compactMapValues { $0?.base64EncodedString() }
    }
  }
}
