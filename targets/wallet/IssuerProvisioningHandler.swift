import MeaPushProvisioning
import OSLog
import PassKit
import UIKit

final class IssuerProvisioningHandler: PKIssuerProvisioningExtensionHandler {
  private struct Session: Decodable {
    let expire: Double
    let token: String
  }

  private struct Card: Decodable {
    let lastFour: String
    let productId: String
    let title: String
    let url: URL
  }

  private struct Provisioning: Decodable {
    let id: String
    let secret: String
  }

  override func status() async -> PKIssuerProvisioningExtensionStatus {
    let status = PKIssuerProvisioningExtensionStatus()
    status.requiresAuthentication = false
    status.passEntriesAvailable = !phoneCards.isEmpty
    status.remotePassEntriesAvailable = !watchCards.isEmpty
    return status
  }

  override func passEntries() async -> [PKIssuerProvisioningExtensionPassEntry] {
    await entries(phoneCards)
  }

  override func remotePassEntries() async -> [PKIssuerProvisioningExtensionPassEntry] {
    await entries(watchCards)
  }

  override func generateAddPaymentPassRequestForPassEntryWithIdentifier(
    _ identifier: String,
    configuration: PKAddPaymentPassRequestConfiguration,
    certificateChain certificates: [Data],
    nonce: Data,
    nonceSignature: Data
  ) async -> PKAddPaymentPassRequest? {
    do {
      return try await MeaPushProvisioning.completeOemTokenization(
        MppCompleteOemTokenizationData(
          tokenizationReceipt: identifier, certificates: certificates, nonce: nonce, nonceSignature: nonceSignature)
      ).addPaymentPassRequest
    } catch {
      Logger().error("pass request: \(String(describing: error))")
      return nil
    }
  }

  private func entries(_ cards: [Card]) async -> [PKIssuerProvisioningExtensionPassEntry] {
    guard let session else { return [] }
    var entries: [PKIssuerProvisioningExtensionPassEntry] = []
    for card in cards {
      guard let art = UIImage(named: card.productId)?.cgImage else { continue }
      do {
        var request = URLRequest(url: card.url, timeoutInterval: 10)
        request.httpShouldHandleCookies = false
        request.setValue("Bearer \(session.token)", forHTTPHeaderField: "Authorization")
        let (data, _) = try await URLSession.shared.data(for: request)
        let provisioning = try JSONDecoder().decode(Provisioning.self, from: data)
        let tokenization = try await MeaPushProvisioning.initializeOemTokenization(
          MppCardDataParameters(cardId: provisioning.id, cardSecret: provisioning.secret))
        guard let configuration = tokenization.addPaymentPassRequestConfiguration,
          let entry = PKIssuerProvisioningExtensionPaymentPassEntry(
            identifier: tokenization.tokenizationReceipt, title: card.title, art: art,
            addRequestConfiguration: configuration)
        else { continue }
        entries.append(entry)
      } catch {
        Logger().error("pass entries: \(String(describing: error))")
      }
    }
    return entries
  }

  private var phoneCards: [Card] {
    cards(
      excluding: PKPassLibrary().passes(of: .secureElement).filter { !$0.isRemotePass }.compactMap(\.secureElementPass))
  }

  private var watchCards: [Card] { cards(excluding: PKPassLibrary().remoteSecureElementPasses) }

  private func cards(excluding passes: [PKSecureElementPass]) -> [Card] {
    guard session != nil, let cards: [Card] = read("wallet.cards") else { return [] }
    return cards.filter { card in !passes.contains { $0.primaryAccountNumberSuffix == card.lastFour } }
  }

  private var session: Session? {
    let session: Session? = read("wallet.session")
    return session.flatMap { $0.expire > Date.now.timeIntervalSince1970 * 1000 ? $0 : nil }
  }

  private func read<T: Decodable>(_ key: String) -> T? {
    var item: CFTypeRef?
    SecItemCopyMatching(
      [
        kSecClass: kSecClassGenericPassword,
        kSecAttrService: "app:no-auth",
        kSecAttrAccount: Data(key.utf8),
        kSecReturnData: true,
      ] as CFDictionary, &item)
    return (item as? Data).flatMap { try? JSONDecoder().decode(T.self, from: $0) }
  }
}
