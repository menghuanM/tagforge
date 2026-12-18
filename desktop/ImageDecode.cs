using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using WpfBitmapCacheOption = System.Windows.Media.Imaging.BitmapCacheOption;
using WpfBitmapCreateOptions = System.Windows.Media.Imaging.BitmapCreateOptions;
using WpfBitmapDecoder = System.Windows.Media.Imaging.BitmapDecoder;
using WpfBitmapSource = System.Windows.Media.Imaging.BitmapSource;
using WpfFormatConvertedBitmap = System.Windows.Media.Imaging.FormatConvertedBitmap;
using WpfPixelFormats = System.Windows.Media.PixelFormats;

namespace TagForge;

/// <summary>
/// 统一图片解码入口。
/// GDI+（System.Drawing）在 Windows 上不支持 WebP，Image.FromFile 会抛「内存不足」这种误导性异常；
/// 所以先走 GDI+（png/jpg/bmp/gif 等常见格式，最快），失败后再回落系统 WIC（WPF 的 BitmapDecoder，
/// 由系统自带的 WebP / AVIF / HEIF 解码器处理）。
/// 反推预处理与缩略图都必须经过这里，否则 WebP 图会在链路第一步就失败。
/// </summary>
internal static class ImageDecode
{
    /// <summary>解码成 GDI+ Bitmap（调用方负责 Dispose）。两种解码器都失败时抛出含双方原因的异常。</summary>
    public static Bitmap Load(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) throw new ArgumentException("图片路径为空", nameof(path));
        if (!File.Exists(path)) throw new FileNotFoundException("图片文件不存在：" + path, path);

        Exception? gdiError = null;
        try
        {
            // 读进内存再解码：避免 GDI+ 长时间占住原图文件句柄（图片队列里删图会失败）
            var bytes = File.ReadAllBytes(path);
            using var ms = new MemoryStream(bytes, writable: false);
            using var img = Image.FromStream(ms, useEmbeddedColorManagement: false, validateImageData: false);
            return new Bitmap(img);
        }
        catch (Exception ex)
        {
            gdiError = ex;
        }

        try
        {
            return DecodeWithWic(path);
        }
        catch (Exception ex)
        {
            throw new InvalidOperationException(
                "无法解码图片：" + Path.GetFileName(path) +
                "（GDI+：" + gdiError.Message + "；WIC：" + ex.Message + "）", ex);
        }
    }

    /// <summary>用系统 WIC 解码器解码（走 WPF 的托管封装，无需额外依赖，支持 WebP 等 GDI+ 不支持的格式）。</summary>
    private static Bitmap DecodeWithWic(string path)
    {
        // OnLoad：整帧读入内存，返回后即可关闭文件流
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        var decoder = WpfBitmapDecoder.Create(
            fs,
            WpfBitmapCreateOptions.PreservePixelFormat | WpfBitmapCreateOptions.IgnoreColorProfile,
            WpfBitmapCacheOption.OnLoad);

        if (decoder.Frames.Count == 0) throw new InvalidOperationException("图片没有可用帧");

        WpfBitmapSource src = decoder.Frames[0];
        if (src.Format != WpfPixelFormats.Bgra32)
        {
            src = new WpfFormatConvertedBitmap(src, WpfPixelFormats.Bgra32, null, 0d);
        }

        var width = src.PixelWidth;
        var height = src.PixelHeight;
        if (width <= 0 || height <= 0) throw new InvalidOperationException("图片尺寸为 0");

        var stride = width * 4;
        var pixels = new byte[stride * height];
        src.CopyPixels(pixels, stride, 0);

        var bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        var data = bmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        try
        {
            for (var y = 0; y < height; y++)
            {
                Marshal.Copy(pixels, y * stride, data.Scan0 + y * data.Stride, stride);
            }
        }
        finally
        {
            bmp.UnlockBits(data);
        }
        return bmp;
    }
}
