// C# / .NET 8+ client for Arnold License Server.
// Requires NuGet package `NSec.Cryptography` for Ed25519 offline verification.

using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Tasks;
using NSec.Cryptography;

namespace Arnold;

public sealed record LicenseClaims(
    [property: JsonPropertyName("sub")] string LicenseId,
    [property: JsonPropertyName("product")] string Product,
    [property: JsonPropertyName("machine")] string Machine,
    [property: JsonPropertyName("mode")] string? Mode,
    [property: JsonPropertyName("plan")] string? Plan,
    [property: JsonPropertyName("features")] string[]? Features,
    [property: JsonPropertyName("fallback_until")] long? FallbackUntil,
    [property: JsonPropertyName("fallback_only")] bool FallbackOnly,
    [property: JsonPropertyName("offline")] bool Offline,
    [property: JsonPropertyName("iat")] long IssuedAt,
    [property: JsonPropertyName("exp")] long ExpiresAt
)
{
    public bool HasFeature(string name) => Features?.Contains(name, StringComparer.Ordinal) ?? false;
}

public static class ArnoldLicense
{
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(10) };

    private static byte[] FromBase64Url(string input)
    {
        var s = input.Replace('-', '+').Replace('_', '/');
        var pad = (4 - s.Length % 4) % 4;
        return Convert.FromBase64String(s + new string('=', pad));
    }

    public static LicenseClaims? Verify(
        string token,
        IEnumerable<string> publicKeys,
        string product,
        string machineId,
        long? releaseDate = null,
        string? feature = null)
    {
        try
        {
            var parts = token.Split('.');
            if (parts.Length != 3) return null;

            using var headDoc = JsonDocument.Parse(FromBase64Url(parts[0]));
            if (!headDoc.RootElement.TryGetProperty("alg", out var alg) || alg.GetString() != "EdDSA")
                return null;

            var signed = Encoding.ASCII.GetBytes($"{parts[0]}.{parts[1]}");
            var sig = FromBase64Url(parts[2]);

            var verified = false;
            foreach (var x in publicKeys)
            {
                var pub = PublicKey.Import(SignatureAlgorithm.Ed25519, FromBase64Url(x), KeyBlobFormat.RawPublicKey);
                if (SignatureAlgorithm.Ed25519.Verify(pub, signed, sig)) { verified = true; break; }
            }
            if (!verified) return null;

            var claims = JsonSerializer.Deserialize<LicenseClaims>(FromBase64Url(parts[1]));
            if (claims is null || claims.Product != product) return null;
            if (claims.Machine != "*" && claims.Machine != machineId) return null;

            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            if (claims.IssuedAt > now + 300) return null;
            var inFallback = claims.FallbackUntil.HasValue && releaseDate.HasValue && releaseDate.Value <= claims.FallbackUntil.Value;

            if (claims.FallbackOnly)
            {
                if (claims.ExpiresAt <= now || !inFallback) return null;
            }
            else if (claims.ExpiresAt <= now && !(claims.Offline && inFallback))
            {
                return null;
            }
            if (!string.IsNullOrEmpty(feature) && !claims.HasFeature(feature)) return null;
            return claims;
        }
        catch
        {
            return null;
        }
    }

    public static async Task<JsonDocument> CallAsync(string server, string action, object payload)
    {
        using var res = await Http.PostAsJsonAsync($"{server.TrimEnd('/')}/v1/{action}", payload);
        var doc = await JsonDocument.ParseAsync(await res.Content.ReadAsStreamAsync());
        if (!res.IsSuccessStatusCode)
        {
            var msg = doc.RootElement.TryGetProperty("message", out var m) ? m.GetString() : res.ReasonPhrase;
            throw new InvalidOperationException(msg ?? "Arnold license request failed");
        }
        return doc;
    }
}
