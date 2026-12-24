using System.Diagnostics;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Rollgate.SDK;

/// <summary>Encodes the user for the X-User-Context header, the way email and attributes reach the API.</summary>
internal static class UserContextHeader
{
    public const string Name = "X-User-Context";

    /// <summary>Proxies in front of the API refuse header lines over 8 KiB with a 400, failing the whole request.</summary>
    public const int MaxLength = 7000;

    // The default encoder turns every non-ASCII letter into six characters; this is not HTML
    private static readonly JsonSerializerOptions Json = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    /// <summary>Returns null when the user_id parameter is enough, or is all that can be sent.</summary>
    public static string? Encode(UserContext? user)
    {
        if (user == null || string.IsNullOrEmpty(user.Id)) return null;
        var hasAttributes = user.Attributes is { Count: > 0 };
        if (string.IsNullOrEmpty(user.Email) && !hasAttributes) return null;

        var context = new Dictionary<string, object?> { ["id"] = user.Id };
        if (!string.IsNullOrEmpty(user.Email)) context["email"] = user.Email;
        if (hasAttributes) context["attributes"] = user.Attributes;

        string header;
        try
        {
            header = Convert.ToBase64String(JsonSerializer.SerializeToUtf8Bytes(context, Json));
        }
        catch (Exception ex) // a converter or a property of the caller's own type can throw anything
        {
            Trace.TraceWarning($"Rollgate: user attributes not sent, only the user ID is: {ex.Message}");
            return null;
        }
        if (header.Length > MaxLength)
        {
            Trace.TraceWarning($"Rollgate: user attributes not sent, only the user ID is: {header.Length} characters once encoded, the limit is {MaxLength}");
            return null;
        }
        return header;
    }
}
