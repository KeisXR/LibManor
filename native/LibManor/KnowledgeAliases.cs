using System;
using System.Collections.Generic;
using System.Linq;

namespace LibManor;

internal static class KnowledgeAliases
{
    internal static string[] Append(IEnumerable<string> existing, string displayName, string text)
    {
        // Only filter new entries. A rename can make an existing alias match the display name.
        var result = existing.ToList();
        var seen = new HashSet<string>(result.Select(alias => alias.ToLowerInvariant()), StringComparer.Ordinal)
        {
            displayName.Trim().ToLowerInvariant()
        };
        foreach (var alias in text.Split([',', '、', '，', '\n', '\r'],
                     StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
        {
            if (seen.Add(alias.ToLowerInvariant())) result.Add(alias);
        }
        return result.ToArray();
    }
}
