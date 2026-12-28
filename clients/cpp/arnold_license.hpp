// Single-header C++17 offline Ed25519 verifier for Arnold License Server.
// Ideal for native desktop apps, games, and VST/AU audio plugins.
// Dependencies: libsodium (<sodium.h>) and nlohmann/json (<nlohmann/json.hpp>).

#pragma once

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>
#include <sodium.h>

namespace arnold {

struct Claims {
    std::string sub;
    std::string product;
    std::string machine;
    std::string mode;
    std::string plan;
    std::vector<std::string> features;
    std::optional<int64_t> fallback_until;
    bool fallback_only = false;
    bool offline = false;
    int64_t iat = 0;
    int64_t exp = 0;

    bool has_feature(const std::string& name) const {
        for (const auto& f : features) if (f == name) return true;
        return false;
    }
};

inline std::optional<std::vector<uint8_t>> b64url_decode(const std::string& in) {
    std::vector<uint8_t> out(in.size());
    size_t out_len = 0;
    if (sodium_base642bin(out.data(), out.size(), in.c_str(), in.size(),
                          nullptr, &out_len, nullptr, sodium_base64_VARIANT_URLSAFE_NO_PADDING) != 0) {
        return std::nullopt;
    }
    out.resize(out_len);
    return out;
}

inline std::optional<Claims> verify(
    const std::string& token,
    const std::vector<std::string>& public_keys_b64url,
    const std::string& product,
    const std::string& machine_id,
    std::optional<int64_t> release_date = std::nullopt,
    const std::string& required_feature = "") {
    const auto d1 = token.find('.');
    const auto d2 = d1 == std::string::npos ? std::string::npos : token.find('.', d1 + 1);
    if (d1 == std::string::npos || d2 == std::string::npos || token.find('.', d2 + 1) != std::string::npos) {
        return std::nullopt;
    }

    auto head_bytes = b64url_decode(token.substr(0, d1));
    auto body_bytes = b64url_decode(token.substr(d1 + 1, d2 - d1 - 1));
    auto sig_bytes = b64url_decode(token.substr(d2 + 1));
    if (!head_bytes || !body_bytes || !sig_bytes || sig_bytes->size() != crypto_sign_BYTES) {
        return std::nullopt;
    }

    auto head = nlohmann::json::parse(head_bytes->begin(), head_bytes->end(), nullptr, false);
    if (head.is_discarded() || head.value("alg", "") != "EdDSA") return std::nullopt;

    const std::string signed_part = token.substr(0, d2);
    bool verified = false;
    for (const auto& x : public_keys_b64url) {
        auto pk = b64url_decode(x);
        if (!pk || pk->size() != crypto_sign_PUBLICKEYBYTES) continue;
        if (crypto_sign_verify_detached(
                sig_bytes->data(),
                reinterpret_cast<const unsigned char*>(signed_part.data()),
                signed_part.size(),
                pk->data()) == 0) {
            verified = true;
            break;
        }
    }
    if (!verified) return std::nullopt;

    auto j = nlohmann::json::parse(body_bytes->begin(), body_bytes->end(), nullptr, false);
    if (j.is_discarded()) return std::nullopt;

    Claims c;
    c.sub = j.value("sub", "");
    c.product = j.value("product", "");
    c.machine = j.value("machine", "");
    c.mode = j.value("mode", "");
    c.plan = j.value("plan", "");
    c.fallback_only = j.value("fallback_only", false);
    c.offline = j.value("offline", false);
    c.iat = j.value("iat", int64_t{0});
    c.exp = j.value("exp", int64_t{0});
    if (j.contains("fallback_until") && j["fallback_until"].is_number_integer()) {
        c.fallback_until = j["fallback_until"].get<int64_t>();
    }
    if (j.contains("features") && j["features"].is_array()) {
        for (const auto& f : j["features"]) if (f.is_string()) c.features.push_back(f.get<std::string>());
    }

    if (c.product != product) return std::nullopt;
    if (c.machine != "*" && c.machine != machine_id) return std::nullopt;

    const int64_t now = std::chrono::duration_cast<std::chrono::seconds>(
                            std::chrono::system_clock::now().time_since_epoch()).count();
    if (c.iat > now + 300) return std::nullopt;
    const bool in_fallback = c.fallback_until && release_date && (*release_date <= *c.fallback_until);

    if (c.fallback_only) {
        if (c.exp <= now || !in_fallback) return std::nullopt;
    } else if (c.exp <= now && !(c.offline && in_fallback)) {
        return std::nullopt;
    }
    if (!required_feature.empty() && !c.has_feature(required_feature)) return std::nullopt;
    return c;
}

} // namespace arnold
