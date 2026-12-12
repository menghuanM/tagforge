using System.Buffers.Binary;
using System.Text;
using System.Text.Json;

namespace TagForge;

internal readonly record struct ImageInfo(int Width, int Height, string? Positive, string? Negative, string Source);

/// <summary>
/// 从 PNG tEXt/iTXt、JPEG EXIF 中提取 A1111 / ComfyUI / NovelAI 内嵌提示词。
/// </summary>
internal static class ImageMeta
{
    public static ImageInfo Inspect(byte[] d)
    {
        var w = 0;
        var h = 0;
        string? pos = null;
        string? neg = null;
        var src = "";

        try
        {
            if (IsPng(d))
            {
                (w, h) = PngSize(d);
                (pos, neg, src) = FromPngTexts(PngTexts(d));
            }
            else if (IsJpeg(d))
            {
                (w, h) = JpegSize(d);
                var text = JpegExifText(d);
                if (!string.IsNullOrWhiteSpace(text))
                {
                    (pos, neg, src) = ParseAny(text, "exif");
                }
            }
            else if (IsWebp(d))
            {
                (w, h) = WebpSize(d);
            }
            else if (IsBmp(d))
            {
                (w, h) = BmpSize(d);
            }
        }
        catch
        {
            // 损坏或不支持的文件：返回已知信息即可
        }

        return new ImageInfo(w, h, pos, neg, src);
    }

    private static bool IsPng(byte[] d) => d.Length > 24 && d[0] == 0x89 && d[1] == 0x50 && d[2] == 0x4E && d[3] == 0x47;
    private static bool IsJpeg(byte[] d) => d.Length > 4 && d[0] == 0xFF && d[1] == 0xD8;
    private static bool IsWebp(byte[] d) => d.Length > 16 && d[0] == 'R' && d[1] == 'I' && d[2] == 'F' && d[3] == 'F' && d[8] == 'W' && d[9] == 'E' && d[10] == 'B' && d[11] == 'P';
    private static bool IsBmp(byte[] d) => d.Length > 26 && d[0] == 'B' && d[1] == 'M';

    private static (int, int) PngSize(byte[] d)
    {
        if (d.Length < 24) return (0, 0);
        return (BinaryPrimitives.ReadInt32BigEndian(d.AsSpan(16, 4)), BinaryPrimitives.ReadInt32BigEndian(d.AsSpan(20, 4)));
    }

    private static Dictionary<string, string> PngTexts(byte[] d)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var p = 8;

        while (p + 12 <= d.Length)
        {
            var len = BinaryPrimitives.ReadInt32BigEndian(d.AsSpan(p, 4));
            if (len < 0 || p + 12 + len > d.Length) break;

            var type = Encoding.ASCII.GetString(d, p + 4, 4);
            var ds = p + 8;

            if (type == "tEXt")
            {
                var z = Array.IndexOf(d, (byte)0, ds, len);
                if (z > ds)
                {
                    var key = Encoding.Latin1.GetString(d, ds, z - ds);
                    map[key] = Encoding.UTF8.GetString(d, z + 1, ds + len - z - 1);
                }
            }
            else if (type == "iTXt")
            {
                var z = Array.IndexOf(d, (byte)0, ds, len);
                if (z > ds && z + 3 <= ds + len)
                {
                    var key = Encoding.Latin1.GetString(d, ds, z - ds);
                    var compressed = d[z + 1];
                    var q = z + 3;
                    var z2 = Array.IndexOf(d, (byte)0, q, ds + len - q);
                    if (z2 >= 0)
                    {
                        var z3 = Array.IndexOf(d, (byte)0, z2 + 1, ds + len - z2 - 1);
                        if (z3 >= 0 && compressed == 0)
                        {
                            map[key] = Encoding.UTF8.GetString(d, z3 + 1, ds + len - z3 - 1);
                        }
                    }
                }
            }

            if (type == "IEND") break;
            p = ds + len + 4;
        }

        return map;
    }

    private static (string?, string?, string) FromPngTexts(Dictionary<string, string> map)
    {
        string[] keys = { "parameters", "prompt", "comment", "description", "sd-metadata", "invokeai_metadata" };
        foreach (var key in keys)
        {
            if (!map.TryGetValue(key, out var value) || string.IsNullOrWhiteSpace(value)) continue;
            var r = ParseAny(value, "png:" + key.ToLowerInvariant());
            if (!string.IsNullOrWhiteSpace(r.Item1)) return r;
        }
        return (null, null, "");
    }

    private static (string?, string?, string) ParseAny(string raw, string source)
    {
        var text = raw.Trim().Trim('\0', ' ', '\r', '\n');
        if (text.Length == 0) return (null, null, "");

        if (text[0] == '{' || text[0] == '[')
        {
            var (p, n) = ParseJson(text);
            if (!string.IsNullOrWhiteSpace(p)) return (p, n, source + "/json");
            return (null, null, "");
        }

        if (text.Contains("Negative prompt:", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("\nSteps:", StringComparison.OrdinalIgnoreCase) ||
            text.StartsWith("Steps:", StringComparison.OrdinalIgnoreCase))
        {
            var (p, n) = ParseA1111(text);
            return (p, n, source + "/a1111");
        }

        return (text, null, source + "/text");
    }

    private static (string?, string?) ParseJson(string text)
    {
        try
        {
            using var doc = JsonDocument.Parse(text);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return (null, null);

            // NovelAI
            if (root.TryGetProperty("prompt", out var np) && np.ValueKind == JsonValueKind.String &&
                (root.TryGetProperty("uc", out _) || root.TryGetProperty("steps", out _)))
            {
                var neg = root.TryGetProperty("uc", out var uc) && uc.ValueKind == JsonValueKind.String ? uc.GetString() : null;
                return (np.GetString(), neg);
            }

            // ComfyUI 工作流（UI 格式）
            if (root.TryGetProperty("nodes", out var nodes) && nodes.ValueKind == JsonValueKind.Array)
                return ParseWorkflow(root);

            // ComfyUI API 格式
            return ParseApiPrompt(root);
        }
        catch
        {
            return (null, null);
        }
    }

    private static (string?, string?) ParseApiPrompt(JsonElement root)
    {
        var map = new Dictionary<string, JsonElement>();
        foreach (var prop in root.EnumerateObject())
        {
            if (prop.Value.ValueKind == JsonValueKind.Object) map[prop.Name] = prop.Value;
        }

        foreach (var kv in map)
        {
            var node = kv.Value;
            var ct = node.TryGetProperty("class_type", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() ?? "" : "";
            if (!ct.Contains("KSampler", StringComparison.OrdinalIgnoreCase)) continue;
            if (!node.TryGetProperty("inputs", out var ins) || ins.ValueKind != JsonValueKind.Object) continue;

            var pos = ResolveText(ins, "positive", map);
            var neg = ResolveText(ins, "negative", map);
            if (!string.IsNullOrWhiteSpace(pos)) return (pos, neg);
        }

        // 兜底：最长的一段 CLIPTextEncode 文本
        string? best = null;
        foreach (var kv in map)
        {
            var t = NodeText(kv.Value);
            if (!string.IsNullOrWhiteSpace(t) && (best == null || t!.Length > best.Length)) best = t;
        }
        return (best, null);
    }

    private static string? ResolveText(JsonElement inputs, string name, Dictionary<string, JsonElement> map)
    {
        if (!inputs.TryGetProperty(name, out var v)) return null;

        if (v.ValueKind == JsonValueKind.Array && v.GetArrayLength() >= 1)
        {
            var id = v[0].ValueKind == JsonValueKind.String ? v[0].GetString() : v[0].GetInt32().ToString();
            if (id != null && map.TryGetValue(id, out var node)) return NodeText(node);
        }

        if (v.ValueKind == JsonValueKind.String) return v.GetString();
        return null;
    }

    private static string? NodeText(JsonElement node)
    {
        if (node.ValueKind != JsonValueKind.Object) return null;
        if (!node.TryGetProperty("inputs", out var ins) || ins.ValueKind != JsonValueKind.Object) return null;
        if (ins.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String) return t.GetString();
        if (ins.TryGetProperty("text_g", out var tg) && tg.ValueKind == JsonValueKind.String) return tg.GetString();
        return null;
    }

    private static (string?, string?) ParseWorkflow(JsonElement root)
    {
        var nodes = root.GetProperty("nodes").EnumerateArray().ToList();
        var links = root.TryGetProperty("links", out var l) && l.ValueKind == JsonValueKind.Array
            ? l.EnumerateArray().ToList()
            : new List<JsonElement>();

        foreach (var node in nodes)
        {
            var type = node.TryGetProperty("type", out var t) ? t.GetString() ?? "" : "";
            if (!type.Contains("KSampler", StringComparison.OrdinalIgnoreCase)) continue;
            if (!node.TryGetProperty("inputs", out var inputs) || inputs.ValueKind != JsonValueKind.Array) continue;

            var posLink = -1;
            var negLink = -1;

            foreach (var input in inputs.EnumerateArray())
            {
                var name = input.TryGetProperty("name", out var n) ? n.GetString() : null;
                if (name != "positive" && name != "negative") continue;
                if (!input.TryGetProperty("link", out var lk) || lk.ValueKind != JsonValueKind.Number) continue;
                if (name == "positive") posLink = lk.GetInt32();
                else negLink = lk.GetInt32();
            }

            var pos = FollowWorkflowLink(posLink, nodes, links);
            var neg = FollowWorkflowLink(negLink, nodes, links);
            if (!string.IsNullOrWhiteSpace(pos)) return (pos, neg);
        }

        return (null, null);
    }

    private static string? FollowWorkflowLink(int linkId, List<JsonElement> nodes, List<JsonElement> links)
    {
        if (linkId < 0) return null;

        foreach (var link in links)
        {
            if (link.ValueKind != JsonValueKind.Array || link.GetArrayLength() < 3) continue;
            if (link[0].ValueKind != JsonValueKind.Number || link[0].GetInt32() != linkId) continue;

            var originId = link[1].GetInt32();
            foreach (var node in nodes)
            {
                if (!node.TryGetProperty("id", out var idEl) || idEl.ValueKind != JsonValueKind.Number) continue;
                if (idEl.GetInt32() != originId) continue;

                if (node.TryGetProperty("widgets_values", out var wv) && wv.ValueKind == JsonValueKind.Array && wv.GetArrayLength() > 0)
                {
                    var first = wv[0];
                    if (first.ValueKind == JsonValueKind.String) return first.GetString();
                }
            }
        }

        return null;
    }

    private static (string?, string?) ParseA1111(string text)
    {
        var negIdx = text.IndexOf("Negative prompt:", StringComparison.OrdinalIgnoreCase);
        var stepsIdx = FindStepsLine(text);

        if (negIdx >= 0)
        {
            var pos = text[..negIdx].Trim();
            var end = stepsIdx > negIdx ? stepsIdx : text.Length;
            var neg = text[(negIdx + "Negative prompt:".Length)..end].Trim();
            return (pos, neg);
        }

        if (stepsIdx > 0) return (text[..stepsIdx].Trim(), null);
        return (text.Trim(), null);
    }

    private static int FindStepsLine(string t)
    {
        var idx = t.LastIndexOf("\nSteps:", StringComparison.OrdinalIgnoreCase);
        if (idx < 0 && t.StartsWith("Steps:", StringComparison.OrdinalIgnoreCase)) idx = 0;
        return idx;
    }

    private static (int, int) JpegSize(byte[] d)
    {
        var p = 2;
        while (p + 9 < d.Length)
        {
            if (d[p] != 0xFF)
            {
                p++;
                continue;
            }

            var m = d[p + 1];
            if (m == 0xD8 || m == 0x01 || (m >= 0xD0 && m <= 0xD7))
            {
                p += 2;
                continue;
            }

            if (m == 0xDA) break;

            var len = (d[p + 2] << 8) | d[p + 3];
            if (len < 2) break;

            if ((m >= 0xC0 && m <= 0xC3) || (m >= 0xC5 && m <= 0xC7) || (m >= 0xC9 && m <= 0xCB) || (m >= 0xCD && m <= 0xCF))
            {
                var h = (d[p + 5] << 8) | d[p + 6];
                var w = (d[p + 7] << 8) | d[p + 8];
                return (w, h);
            }

            p += 2 + len;
        }

        return (0, 0);
    }

    private static string? JpegExifText(byte[] d)
    {
        var p = 2;
        while (p + 4 <= d.Length)
        {
            if (d[p] != 0xFF)
            {
                p++;
                continue;
            }

            var m = d[p + 1];
            if (m == 0xD8 || m == 0x01 || (m >= 0xD0 && m <= 0xD7))
            {
                p += 2;
                continue;
            }

            if (m == 0xDA) break;

            var len = (d[p + 2] << 8) | d[p + 3];
            if (len < 2 || p + 2 + len > d.Length) break;

            if (m == 0xE1 && len > 8 && d[p + 4] == 'E' && d[p + 5] == 'x' && d[p + 6] == 'i' && d[p + 7] == 'f')
            {
                var txt = TiffText(d, p + 10, p + 2 + len);
                if (!string.IsNullOrWhiteSpace(txt)) return txt;
            }

            p += 2 + len;
        }

        return null;
    }

    private static string? TiffText(byte[] d, int start, int end)
    {
        if (start + 8 > end) return null;

        var le = d[start] == 'I';

        ushort U16(int o) => le
            ? (ushort)(d[o] | (d[o + 1] << 8))
            : (ushort)((d[o] << 8) | d[o + 1]);

        uint U32(int o) => le
            ? (uint)(d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24))
            : (uint)((d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]);

        if (U16(start + 2) != 42) return null;

        var ifd0 = (int)U32(start + 4);
        if (ifd0 <= 0 || start + ifd0 + 2 > end) return null;

        var exifOffset = 0;
        string? description = null;

        void ReadIfd(int offset, bool isExif)
        {
            if (offset <= 0 || start + offset + 2 > end) return;
            var count = U16(start + offset);

            for (var i = 0; i < count; i++)
            {
                var e = start + offset + 2 + i * 12;
                if (e + 12 > end) break;

                var tag = U16(e);
                var type = U16(e + 2);
                var num = (int)U32(e + 4);
                var size = TypeSize(type) * num;
                if (size <= 0) continue;

                var valueOffset = size <= 4 ? e + 8 : start + (int)U32(e + 8);
                if (valueOffset < start || valueOffset + size > end) continue;

                if (!isExif && tag == 0x8769)
                {
                    exifOffset = (int)U32(e + 8);
                }
                else if (!isExif && tag == 0x010E)
                {
                    description = Encoding.UTF8.GetString(d, valueOffset, size).TrimEnd('\0', ' ');
                }
                else if (isExif && tag == 0x9286)
                {
                    var uc = ReadUserComment(d, valueOffset, size, le);
                    if (!string.IsNullOrWhiteSpace(uc)) description = uc;
                }
            }
        }

        ReadIfd(ifd0, false);
        if (exifOffset > 0) ReadIfd(exifOffset, true);

        return description;
    }

    private static int TypeSize(int type) => type switch
    {
        1 => 1,  // BYTE
        2 => 1,  // ASCII
        3 => 2,  // SHORT
        4 => 4,  // LONG
        5 => 8,  // RATIONAL
        6 => 1,  // SBYTE
        7 => 1,  // UNDEFINED
        8 => 2,  // SSHORT
        9 => 4,  // SLONG
        10 => 8, // SRATIONAL
        11 => 4, // FLOAT
        12 => 8, // DOUBLE
        _ => 1
    };

    private static string? ReadUserComment(byte[] d, int off, int count, bool le)
    {
        if (count <= 8) return null;

        var enc = Encoding.ASCII.GetString(d, off, 8);
        var body = off + 8;
        var len = count - 8;
        if (len <= 0) return null;

        if (enc.StartsWith("UNICODE", StringComparison.Ordinal))
        {
            if (len >= 2 && d[body] == 0xFF && d[body + 1] == 0xFE)
                return Encoding.Unicode.GetString(d, body + 2, len - 2).TrimEnd('\0', ' ');
            if (len >= 2 && d[body] == 0xFE && d[body + 1] == 0xFF)
                return Encoding.BigEndianUnicode.GetString(d, body + 2, len - 2).TrimEnd('\0', ' ');
            return (le ? Encoding.Unicode : Encoding.BigEndianUnicode).GetString(d, body, len).TrimEnd('\0', ' ');
        }

        return Encoding.UTF8.GetString(d, body, len).TrimEnd('\0', ' ');
    }

    private static (int, int) WebpSize(byte[] d)
    {
        if (d.Length < 30) return (0, 0);

        var fourcc = Encoding.ASCII.GetString(d, 12, 4);
        if (fourcc == "VP8X")
        {
            var w = 1 + (d[24] | (d[25] << 8) | (d[26] << 16));
            var h = 1 + (d[27] | (d[28] << 8) | (d[29] << 16));
            return (w, h);
        }

        if (fourcc == "VP8L" && d.Length >= 25)
        {
            var b = d[21] | (d[22] << 8) | (d[23] << 16) | (d[24] << 24);
            var w = (b & 0x3FFF) + 1;
            var h = ((b >> 14) & 0x3FFF) + 1;
            return (w, h);
        }

        if (fourcc == "VP8 " && d.Length >= 30)
        {
            var w = (d[26] | (d[27] << 8)) & 0x3FFF;
            var h = (d[28] | (d[29] << 8)) & 0x3FFF;
            return (w, h);
        }

        return (0, 0);
    }

    private static (int, int) BmpSize(byte[] d)
    {
        if (d.Length < 26) return (0, 0);
        return (BitConverter.ToInt32(d, 18), Math.Abs(BitConverter.ToInt32(d, 22)));
    }
}
