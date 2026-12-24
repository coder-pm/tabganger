import Foundation

/// The API token. Its description hides the value, so a log line can't leak it.
public struct APIToken: Equatable, Sendable, Encodable, CustomStringConvertible {
    public let value: String

    public init(_ value: String) {
        self.value = value
    }

    /// A new token: 32 bytes from the system's secure generator as base64url, 43 characters.
    public static func generate() -> APIToken {
        var generator = SystemRandomNumberGenerator()
        let bytes = (0..<32).map { _ in UInt8.random(in: .min ... .max, using: &generator) }
        return APIToken(
            Data(bytes).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        )
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(value)
    }

    public var description: String { "[token]" }
}

/// Where the token is kept between launches.
public protocol TokenStore: AnyObject {
    /// Returns nil when no token was stored yet. Throws when the store can't be read.
    func read() throws -> APIToken?
    func write(_ token: APIToken) throws
}

public final class InMemoryTokenStore: TokenStore {
    private var token: APIToken?

    public init(_ token: APIToken? = nil) {
        self.token = token
    }

    public func read() throws -> APIToken? { token }
    public func write(_ token: APIToken) throws { self.token = token }
}
