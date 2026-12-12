using System.Drawing;
using System.Drawing.Imaging;
using System.Windows.Forms;

var output = args.Length > 0 ? args[0] : "shot.png";
var bounds = SystemInformation.VirtualScreen;

using var bitmap = new Bitmap(bounds.Width, bounds.Height);
using var graphics = Graphics.FromImage(bitmap);
graphics.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bitmap.Size);
bitmap.Save(output, ImageFormat.Png);
Console.WriteLine($"{output} {bounds.Width}x{bounds.Height}");
