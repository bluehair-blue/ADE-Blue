using System.Globalization;
using System.Text.RegularExpressions;

namespace AdeBlue;

static class Oklch
{
    // OKLCH is the authored format; Windows Forms receives sRGB at the drawing boundary.
    // Conversion reference: https://www.w3.org/TR/css-color-4/#color-conversion-code
    internal static Color Parse(string value) => ParseWithGamut(value).Color;

    internal static (Color Color, double Lightness, double RequestedChroma, double MappedChroma) ParseWithGamut(string value)
    {
        var match = Regex.Match(value.Trim(), @"^oklch\(([\d.]+)(%)?\s+([\d.]+)\s+([\d.]+)(?:\s*/\s*([\d.]+)(%)?)?\)$");
        if (!match.Success) throw new FormatException("Expected an oklch color");
        var l = double.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture) / (match.Groups[2].Success ? 100 : 1);
        var c = double.Parse(match.Groups[3].Value, CultureInfo.InvariantCulture);
        var h = double.Parse(match.Groups[4].Value, CultureInfo.InvariantCulture) * Math.PI / 180;
        var alpha = 1d;
        if (match.Groups[5].Success)
            alpha = double.Parse(match.Groups[5].Value, CultureInfo.InvariantCulture) / (match.Groups[6].Success ? 100 : 1);
        if (!double.IsFinite(l + c + h + alpha) || l < 0 || l > 1 || c < 0 || alpha < 0 || alpha > 1)
            throw new FormatException("Invalid oklch components");
        (double R, double G, double B) Linear(double chroma)
        {
            var a = chroma * Math.Cos(h); var b = chroma * Math.Sin(h);
            var x = Math.Pow(l + 0.3963377773761749 * a + 0.2158037573099136 * b, 3);
            var y = Math.Pow(l - 0.1055613458156586 * a - 0.0638541728258133 * b, 3);
            var z = Math.Pow(l - 0.0894841775298119 * a - 1.2914855480194092 * b, 3);
            return (4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
                -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
                -0.0041960863 * x - 0.7034186147 * y + 1.7076147010 * z);
        }
        static bool InGamut((double R, double G, double B) rgb)
            => rgb.R >= -0.000001 && rgb.R <= 1.000001 && rgb.G >= -0.000001 && rgb.G <= 1.000001 && rgb.B >= -0.000001 && rgb.B <= 1.000001;
        var linear = Linear(c);
        var mappedC = c;
        if (!InGamut(linear))
        {
            var lower = 0d; var upper = c;
            for (var i = 0; i < 24; i++) { var middle = (lower + upper) / 2; if (InGamut(Linear(middle))) lower = middle; else upper = middle; }
            mappedC = lower;
            linear = Linear(lower);
        }
        static int Encode(double channel)
        {
            channel = Math.Clamp(channel, 0, 1);
            var srgb = channel <= 0.0031308 ? 12.92 * channel : 1.055 * Math.Pow(channel, 1 / 2.4) - 0.055;
            return (int)Math.Round(srgb * 255);
        }
        var aByte = Math.Clamp((int)Math.Round(alpha * 255), 0, 255);
        return (Color.FromArgb(aByte, Encode(linear.R), Encode(linear.G), Encode(linear.B)), l, c, mappedC);
    }

    internal static double WcagContrast(Color a, Color b)
    {
        static double RelLum(Color c)
        {
            static double Lin(byte ch) { var u = ch / 255.0; return u <= 0.03928 ? u / 12.92 : Math.Pow((u + 0.055) / 1.055, 2.4); }
            return 0.2126 * Lin(c.R) + 0.7152 * Lin(c.G) + 0.0722 * Lin(c.B);
        }
        var la = RelLum(a); var lb = RelLum(b);
        return (Math.Max(la, lb) + 0.05) / (Math.Min(la, lb) + 0.05);
    }

    // APCA-W3 (SAPC 0.0.98G-4g): 양수는 밝은 바탕 위 어두운 글자, 음수는 어두운 바탕 위 밝은 글자.
    internal static double ApcaContrast(Color text, Color background)
    {
        static double Y(Color c)
            => 0.2126729 * Math.Pow(c.R / 255.0, 2.4) + 0.7151522 * Math.Pow(c.G / 255.0, 2.4) + 0.0721750 * Math.Pow(c.B / 255.0, 2.4);
        var yt = Y(text); var yb = Y(background);
        if (yt < 0.022) yt += Math.Pow(0.022 - yt, 1.414);
        if (yb < 0.022) yb += Math.Pow(0.022 - yb, 1.414);
        if (Math.Abs(yb - yt) < 0.0005) return 0;
        if (yb > yt)
        {
            var sapc = (Math.Pow(yb, 0.56) - Math.Pow(yt, 0.57)) * 1.14;
            return sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
        }
        var rev = (Math.Pow(yb, 0.65) - Math.Pow(yt, 0.62)) * 1.14;
        return rev > -0.1 ? 0 : (rev + 0.027) * 100;
    }
}
