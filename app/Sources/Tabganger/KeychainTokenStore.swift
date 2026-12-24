import Foundation
import Security
import TabgangerCore

struct KeychainError: LocalizedError {
    let status: OSStatus

    var errorDescription: String? {
        "The Keychain did not give access to the API token (code \(status)). Unlock the Keychain or allow the access, then try again."
    }
}

/// Keeps the API token in the login Keychain of the user.
final class KeychainTokenStore: TokenStore {
    private var item: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: AppInfo.bundleIdentifier,
            kSecAttrAccount as String: "api-token",
            kSecAttrSynchronizable as String: false,
        ]
    }

    func read() throws -> APIToken? {
        var query = item
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
        guard let data = result as? Data, let text = String(data: data, encoding: .utf8) else {
            throw KeychainError(status: errSecDecode)
        }
        return APIToken(text)
    }

    func write(_ token: APIToken) throws {
        let value: [String: Any] = [kSecValueData as String: Data(token.value.utf8)]
        var status = SecItemUpdate(item as CFDictionary, value as CFDictionary)
        if status == errSecItemNotFound {
            var new = item.merging(value) { _, second in second }
            new[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(new as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }
}
