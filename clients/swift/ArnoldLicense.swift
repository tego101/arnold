// Zero-dependency Swift client for Arnold License Server (macOS 12+ / iOS 15+).
// Uses Apple CryptoKit for offline Ed25519 JWT verification.

import CryptoKit
import Foundation

public struct ArnoldClaims: Decodable, Sendable {
    public let sub: String
    public let product: String
    public let machine: String
    public let mode: String?
    public let plan: String?
    public let features: [String]?
    public let fallbackUntil: Int64?
    public let fallbackOnly: Bool?
    public let offline: Bool?
    public let iat: Int64
    public let exp: Int64

    enum CodingKeys: String, CodingKey {
        case sub, product, machine, mode, plan, features, offline, iat, exp
        case fallbackUntil = "fallback_until"
        case fallbackOnly = "fallback_only"
    }

    public func hasFeature(_ name: String) -> Bool {
        features?.contains(name) ?? false
    }
}

public enum ArnoldLicense {
    private static func b64urlDecode(_ input: String) -> Data? {
        var s = input.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let rem = s.count % 4
        if rem > 0 { s += String(repeating: "=", count: 4 - rem) }
        return Data(base64Encoded: s)
    }

    /// Offline Ed25519 JWT verification. Pass one or more base64url `x` public keys for rotation support.
    public static func verify(
        token: String,
        publicKeys: [String],
        product: String,
        machineId: String,
        releaseDate: Int64? = nil,
        feature: String? = nil
    ) -> ArnoldClaims? {
        let parts = token.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3,
              let headData = b64urlDecode(String(parts[0])),
              let bodyData = b64urlDecode(String(parts[1])),
              let sigData = b64urlDecode(String(parts[2])),
              let header = try? JSONSerialization.jsonObject(with: headData) as? [String: Any],
              (header["alg"] as? String) == "EdDSA"
        else { return nil }

        let signedData = Data("\(parts[0]).\(parts[1])".utf8)
        let verified = publicKeys.contains { x in
            guard let keyBytes = b64urlDecode(x),
                  let pubKey = try? Curve25519.Signing.PublicKey(rawRepresentation: keyBytes)
            else { return false }
            return pubKey.isValidSignature(sigData, for: signedData)
        }
        guard verified, let claims = try? JSONDecoder().decode(ArnoldClaims.self, from: bodyData) else {
            return nil
        }
        guard claims.product == product,
              claims.machine == "*" || claims.machine == machineId
        else { return nil }

        let now = Int64(Date().timeIntervalSince1970)
        if claims.iat > now + 300 { return nil }
        let inFallback = claims.fallbackUntil.flatMap { cutoff in releaseDate.map { $0 <= cutoff } } ?? false

        if claims.fallbackOnly == true {
            guard claims.exp > now && inFallback else { return nil }
        } else if claims.exp <= now {
            guard claims.offline == true && inFallback else { return nil }
        }
        if let feature, !claims.hasFeature(feature) { return nil }
        return claims
    }

    /// Calls /v1/activate, /v1/refresh, /v1/heartbeat, /v1/deactivate, or /v1/trial.
    public static func call(
        server: URL,
        action: String,
        payload: [String: Any]
    ) async throws -> [String: Any] {
        var req = URLRequest(url: server.appendingPathComponent("v1/\(action)"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await URLSession.shared.data(for: req)
        return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }
}
