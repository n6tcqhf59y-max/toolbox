# 屏幕翻译的 OCR 工作进程（常驻）。
#
# 为什么是 PowerShell：Windows 自带 OCR（Windows.Media.Ocr）是 WinRT API，Node 侧要调它得编译原生模块，
# 本机没有 C++ 工具链；PowerShell 5.1 能直接加载 WinRT 类型。进程常驻，只付一次启动费。
#
# 协议（每行一条，UTF-8 JSON / 纯文本命令）：
#   stdout → {"t":"ready", W,H,tile,cols,rows,lang}
#            {"t":"frame", "changed":[tileIndex,...], "moved":[id,...], "scroll":{"dx":..,"dy":..,"ids":[id,...]}}
#                 changed = 和上一帧不同的 tile（按像素比较）；moved = 字本身变了的行（见 StCap.Track）
#                 scroll = 同一笔画像整体挪了多少（内容滚动）。没有则省略。跟滚的行不会出现在 moved 里。
#            {"t":"ocr", "req":k, "y0":..,"y1":.., "lines":[{id,s,x,y,w,h,bg,fg,ws}], "olds":[bool...]}  坐标是屏幕物理像素
#            {"t":"err", "msg":...}
#            每行带 id = worker 记下的这行字样（之后每帧盯着它）；olds = 命令里传来的旧行 id 在这一帧字是不是原样（顺序对应）
#   stdin  ← "ocr <req> <y0> <y1> [id,id,...]"   识别最近一帧里 [y0,y1) 这条横条（全宽），可附横条里旧行的 id
#            "keep id,id,..."                    只留这些行，其余的不再盯
#            "pause" / "resume" / "quit"
#
# 截屏用 GDI CopyFromScreen：设了 WDA_EXCLUDEFROMCAPTURE 的窗口（翻译浮层自己）不会被截进来，
# 所以 OCR 永远看到的是底下的英文原文，不会自己翻译自己。

param([int]$IntervalMs = 100, [string]$Lang = 'en-US')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public static class StDpi {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
    // PowerShell 默认是 DPI-unaware：在 150% 缩放下截到的是被放大模糊的 1707x960 虚拟坐标。
    // 必须在碰任何 GDI/Screen 之前切成 per-monitor v2，坐标才是物理像素。
    public static void Init() {
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
    }
}

public class StCap {
    public int X, Y, W, H, Tile, Cols, Rows;
    public byte[] Frame;           // 最近一帧 BGRA，stride = W*4
    Bitmap bmp;
    long[] prev;

    public StCap(int x, int y, int w, int h, int tile) {
        X = x; Y = y; W = w; H = h; Tile = tile;
        Cols = (W + Tile - 1) / Tile; Rows = (H + Tile - 1) / Tile;
        bmp = new Bitmap(W, H, PixelFormat.Format32bppArgb);
        Frame = new byte[W * H * 4];
    }

    // 截一帧；返回变化的 tile 下标（逗号分隔），没变返回 null。第一帧视为全部变化。
    public string Grab() {
        using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(X, Y, 0, 0, new Size(W, H), CopyPixelOperation.SourceCopy);
        var bd = bmp.LockBits(new Rectangle(0, 0, W, H), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try { Marshal.Copy(bd.Scan0, Frame, 0, Frame.Length); } finally { bmp.UnlockBits(bd); }

        long[] sig = new long[Cols * Rows];
        // 每个 tile 隔 3 行隔 3 列取样做指纹：够抓到文字变化，又不必扫全部 1400 万字节
        for (int y = 0; y < H; y += 3) {
            int ty = y / Tile, row = y * W * 4;
            for (int x = 0; x < W; x += 3) {
                int i = row + x * 4;
                int v = Frame[i] | (Frame[i + 1] << 8) | (Frame[i + 2] << 16);
                int t = ty * Cols + x / Tile;
                sig[t] = sig[t] * 1000003 + v;
            }
        }
        StringBuilder sb = null;
        for (int t = 0; t < sig.Length; t++) {
            if (prev == null || prev[t] != sig[t]) {
                if (sb == null) sb = new StringBuilder(); else sb.Append(',');
                sb.Append(t);
            }
        }
        prev = sig;
        return sb == null ? null : sb.ToString();
    }

    public byte[] Strip(int y0, int y1) {
        var b = new byte[(y1 - y0) * W * 4];
        Buffer.BlockCopy(Frame, y0 * W * 4, b, 0, b.Length);
        return b;
    }

    // 一个矩形里全部像素的指纹（16 位十六进制）。tool.js 拿它判断某行文字的像素是不是一点没变：
    // 没变就沿用上次的识别结果，不让 OCR 的随机抖动（框差 1px、标点认得不一样）把译文换掉。
    public string Hash(int x, int y, int w, int h) {
        int x0 = Math.Max(0, x), y0 = Math.Max(0, y), x1 = Math.Min(W, x + w), y1 = Math.Min(H, y + h);
        ulong s = 14695981039346656037UL;
        for (int yy = y0; yy < y1; yy++) {
            int row = yy * W * 4;
            for (int xx = x0; xx < x1; xx++) {
                int i = row + xx * 4;
                s = (s ^ (uint)(Frame[i] | (Frame[i + 1] << 8) | (Frame[i + 2] << 16))) * 1099511628211UL;
            }
        }
        return s.ToString("x16");
    }

    // ---- 盯行：字本身变没变 ----
    // 为什么不比像素：玻璃 / 半透明窗口（Claude Code 这类）身后一变，整块窗口背景重绘，字底下的颜色、
    // 字边缘的抗锯齿像素全跟着变，字一笔没动。按像素判 = 满屏译文一直被藏起来等重认重翻
    // （实测一秒里 58 段只剩 6 段在显示，用户看到的就是"很多英文没翻"）。
    // 所以每行记一张「离背景多远」的图（亮度差，背景亮度取行框外一圈的中位数，背景变亮变暗会跟着走），
    // 比较时只数明确翻转的像素：原来是笔画（差 > 64）现在成了背景（< 24），或反过来；中间的抗锯齿边缘不算。
    // 按约一个字高的宽度分格，任何一格翻转数过线就算这行变了（改一个数字也抓得到）。
    class Rec { public int X, Y, W, H; public byte[] D; public bool Moved; public bool Follows; public bool Stale; public int[] PX, PY; public byte[] PL; public int PN; }
    System.Collections.Generic.Dictionary<int, Rec> recs = new System.Collections.Generic.Dictionary<int, Rec>();
    int nextId = 1;

    int Lum(int x, int y) {
        if (x < 0) x = 0; if (y < 0) y = 0; if (x >= W) x = W - 1; if (y >= H) y = H - 1;
        int i = (y * W + x) * 4;
        return (Frame[i] * 29 + Frame[i + 1] * 150 + Frame[i + 2] * 77) >> 8;
    }
    int BgLum(int x, int y, int w, int h) {
        var v = new System.Collections.Generic.List<int>();
        for (int xx = x - 2; xx <= x + w + 1; xx += 2) { v.Add(Lum(xx, y - 2)); v.Add(Lum(xx, y + h + 1)); }
        for (int yy = y; yy < y + h; yy += 2) { v.Add(Lum(x - 2, yy)); v.Add(Lum(x + w + 1, yy)); }
        v.Sort();
        return v[v.Count / 2];
    }
    byte[] DMap(int x, int y, int w, int h) {
        int bg = BgLum(x, y, w, h);
        var d = new byte[w * h];
        for (int yy = 0; yy < h; yy++) for (int xx = 0; xx < w; xx++) d[yy * w + xx] = (byte)Math.Min(255, Math.Abs(Lum(x + xx, y + yy) - bg));
        return d;
    }
    bool Changed(Rec r) {
        // 刚跟完滚动时整张差值图还是旧坐标上的，不能拿来比。笔画样本还在：
        // 对新位置对得上就重采一次当没改字，对不上才是真的换了内容。
        if (r.Stale) {
            int sc = ScoreAt(r, r.X, r.Y);
            r.Stale = false;
            if (sc >= 680) { Rebuild(r); return false; }
            return true;
        }
        var cur = DMap(r.X, r.Y, r.W, r.H);
        int cell = Math.Max(8, r.H);
        int lim = Math.Max(4, cell * r.H * 3 / 100);
        for (int c0 = 0; c0 < r.W; c0 += cell) {
            int c1 = Math.Min(r.W, c0 + cell), n = 0;
            for (int yy = 0; yy < r.H; yy++) for (int xx = c0; xx < c1; xx++) {
                int a = r.D[yy * r.W + xx], b = cur[yy * r.W + xx];
                if ((a > 64 && b < 24) || (a < 24 && b > 64)) n++;
            }
            if (n >= lim) return true;
        }
        return false;
    }
    void Rebuild(Rec r) {
        r.D = DMap(r.X, r.Y, r.W, r.H);
        int nInk = 0;
        for (int i = 0; i < r.D.Length; i++) if (r.D[i] > 64) nInk++;
        int cap = 72;
        int step = Math.Max(1, nInk / cap);
        int room = nInk == 0 ? 1 : Math.Min(cap, nInk);
        var px = new int[room];
        var py = new int[room];
        var pl = new byte[room];
        int seen = 0, n = 0;
        for (int yy = 0; yy < r.H && n < room; yy++) for (int xx = 0; xx < r.W && n < room; xx++) {
            if (r.D[yy * r.W + xx] <= 64) continue;
            if ((seen++ % step) != 0) continue;
            px[n] = xx; py[n] = yy; pl[n] = (byte)Lum(r.X + xx, r.Y + yy); n++;
        }
        r.PX = px; r.PY = py; r.PL = pl; r.PN = n;
    }
    public void UseFrame(byte[] bgra) {
        if (bgra != null && bgra.Length == Frame.Length) Frame = bgra;
    }
    public int Track(int x, int y, int w, int h) {
        x = Math.Max(0, Math.Min(W - 1, x)); y = Math.Max(0, Math.Min(H - 1, y));
        w = Math.Max(1, Math.Min(W - x, w)); h = Math.Max(1, Math.Min(H - y, h));
        var r = new Rec { X = x, Y = y, W = w, H = h };
        Rebuild(r);
        int id = nextId++;
        recs[id] = r;
        return id;
    }
    bool MostlyOn(int x, int y, int w, int h) {
        int x0 = Math.Max(0, x), y0 = Math.Max(0, y), x1 = Math.Min(W, x + w), y1 = Math.Min(H, y + h);
        int vis = Math.Max(0, x1 - x0) * Math.Max(0, y1 - y0);
        return vis * 2 >= w * h;
    }
    int ScoreAt(Rec r, int x, int y) {
        if (r.PN < 8 || r.PL == null) return 0;
        int hit = 0, tot = 0;
        for (int i = 0; i < r.PN; i++) {
            int xx = x + r.PX[i], yy = y + r.PY[i];
            if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
            tot++;
            // 对上原来的笔画亮度，而不是「只要和底色不同」。错位时底色一混，后者会把空白也算成笔画。
            if (Math.Abs(Lum(xx, yy) - r.PL[i]) <= 42) hit++;
        }
        if (tot * 2 < r.PN) return 0;
        return hit * 1000 / tot;
    }
    void BestShift(Rec r, out int dx, out int dy, out int score) {
        // 先在 ±40px 里逐像素找（慢滚、滚轮一格），对不上再放宽。
        // 快甩一帧能走几百像素，只搜 ±480 会跟丢，译文就钉在原地。
        int baseS = ScoreAt(r, r.X, r.Y);
        int bx = r.X, by = r.Y, bs = baseS;
        for (int oy = -40; oy <= 40; oy++) {
            if (oy == 0) continue;
            int s = ScoreAt(r, r.X, r.Y + oy);
            if (s > bs) { bs = s; by = r.Y + oy; bx = r.X; }
        }
        // 笔画还在原地、附近也没有更好的位置：这行没滚，别再全屏搜（否则每帧都在扫）。
        // 笔画已经离开原位，才往更远处找，快甩时一帧能走出几百像素。
        bool hunt = bs < baseS + 120 && baseS < 780;
        if (hunt) {
            for (int oy = -240; oy <= 240; oy += 4) {
                if (oy >= -40 && oy <= 40) continue;
                int s = ScoreAt(r, r.X, r.Y + oy);
                if (s > bs) { bs = s; by = r.Y + oy; bx = r.X; }
            }
        }
        if (hunt && bs < baseS + 120) {
            for (int oy = -1200; oy <= 1200; oy += 16) {
                if (oy >= -240 && oy <= 240) continue;
                int s = ScoreAt(r, r.X, r.Y + oy);
                if (s > bs) { bs = s; by = r.Y + oy; bx = r.X; }
            }
        }
        int cy = by;
        for (int oy = cy - 4; oy <= cy + 4; oy++) {
            int s = ScoreAt(r, r.X, oy);
            if (s > bs) { bs = s; by = oy; bx = r.X; }
        }
        for (int ox = -40; ox <= 40; ox++) {
            int s = ScoreAt(r, r.X + ox, by);
            if (s > bs) { bs = s; bx = r.X + ox; }
        }
        // 竖向已经对上时 bs 会很高，横移仍要单独往外找。
        if (hunt) {
            for (int ox = -240; ox <= 240; ox += 4) {
                if (ox >= -40 && ox <= 40) continue;
                int s = ScoreAt(r, r.X + ox, by);
                if (s > bs) { bs = s; bx = r.X + ox; }
            }
        }
        if (hunt && bs < baseS + 120) {
            for (int ox = -640; ox <= 640; ox += 16) {
                if (ox >= -240 && ox <= 240) continue;
                int s = ScoreAt(r, r.X + ox, by);
                if (s > bs) { bs = s; bx = r.X + ox; }
            }
        }
        int rx = bx;
        for (int ox = rx - 4; ox <= rx + 4; ox++) {
            int s = ScoreAt(r, ox, by);
            if (s > bs) { bs = s; bx = ox; }
        }
        dx = bx - r.X; dy = by - r.Y; score = bs;
    }
    // 若干行的笔画挪到了同一个新位置，就是内容在滚动。返回 JSON，没有则 null。
    // 只在面积最大的几行上搜索，不给每一行重画差值图——行一多，逐行扫像素会把整个软件拖死。
    // 跟滚的行只改坐标，笔画样本留着；差值图标成过期，停下来再重采。
    public string Follow() {
        int nTop = 0;
        int[] topId = new int[6];
        int[] topArea = new int[6];
        foreach (var kv in recs) {
            Rec r = kv.Value;
            if (r.PN < 8) continue;
            int area = r.W * r.H;
            if (nTop < 6) { topId[nTop] = kv.Key; topArea[nTop] = area; nTop++; }
            else {
                int small = 0;
                for (int i = 1; i < 6; i++) if (topArea[i] < topArea[small]) small = i;
                if (area <= topArea[small]) continue;
                topId[small] = kv.Key; topArea[small] = area;
            }
        }
        if (nTop == 0) return null;
        int vn = 0;
        int[] vdx = new int[6];
        int[] vdy = new int[6];
        int[] vsc = new int[6];
        int[] vid = new int[6];
        for (int i = 0; i < nTop; i++) {
            Rec r = recs[topId[i]];
            int baseScore = ScoreAt(r, r.X, r.Y);
            int dx, dy, sc;
            BestShift(r, out dx, out dy, out sc);
            if (sc < 700 || sc < baseScore + 120) continue;
            if (Math.Abs(dx) < 2 && Math.Abs(dy) < 2) continue;
            vdx[vn] = dx; vdy[vn] = dy; vsc[vn] = sc; vid[vn] = topId[i]; vn++;
        }
        if (vn == 0) return null;
        int best = 0, bestN = 0;
        for (int i = 0; i < vn; i++) {
            int n = 0;
            for (int j = 0; j < vn; j++) if (Math.Abs(vdx[i] - vdx[j]) <= 6 && Math.Abs(vdy[i] - vdy[j]) <= 6) n++;
            if (n > bestN || (n == bestN && vsc[i] > vsc[best])) { bestN = n; best = i; }
        }
        Rec winner = recs[vid[best]];
        if (bestN < 2 && !(bestN == 1 && vsc[best] >= 860 && winner.W >= 100)) return null;
        int dx0 = vdx[best], dy0 = vdy[best];
        var shifted = new System.Collections.Generic.List<int>();
        var drop = new System.Collections.Generic.List<int>();
        foreach (var kv in recs) {
            Rec r = kv.Value;
            if (r.PN < 8) continue;
            int nx = r.X + dx0, ny = r.Y + dy0;
            int sc = ScoreAt(r, nx, ny);
            int baseScore = ScoreAt(r, r.X, r.Y);
            bool leaving = MostlyOn(r.X, r.Y, r.W, r.H) && !MostlyOn(nx, ny, r.W, r.H);
            bool match = sc >= 680 && sc >= baseScore + 80;
            bool keep = r.Follows && sc >= 450 && sc + 100 >= baseScore;
            if (!match && !keep && !(leaving && sc >= 400)) {
                if (r.Follows && sc < 400) r.Follows = false;
                continue;
            }
            r.X = nx; r.Y = ny;
            r.Follows = true;
            r.Stale = true;
            r.Moved = false;
            shifted.Add(kv.Key);
            if (!MostlyOn(r.X, r.Y, r.W, r.H)) drop.Add(kv.Key);
        }
        foreach (var id in drop) recs.Remove(id);
        if (shifted.Count == 0) return null;
        var sb = new StringBuilder();
        sb.Append("{\"dx\":").Append(dx0).Append(",\"dy\":").Append(dy0).Append(",\"ids\":[");
        for (int i = 0; i < shifted.Count; i++) { if (i > 0) sb.Append(','); sb.Append(shifted[i]); }
        sb.Append("]}");
        return sb.ToString();
    }
    public void Keep(string ids) {
        var keep = new System.Collections.Generic.HashSet<int>();
        if (ids != null && ids != "-") foreach (var t in ids.Split(',')) { int v; if (int.TryParse(t, out v)) keep.Add(v); }
        var drop = new System.Collections.Generic.List<int>();
        foreach (var k in recs.Keys) if (!keep.Contains(k)) drop.Add(k);
        foreach (var k in drop) recs.Remove(k);
    }
    // 这行从记下到现在（这一帧）字没变过
    public bool Same(int id) {
        Rec r;
        if (!recs.TryGetValue(id, out r) || r.Moved) return false;
        if (Changed(r)) { r.Moved = true; return false; }
        return true;
    }
    // 画面有变化时查一遍所有盯着的行，返回刚变了的 id（逗号分隔，每行只报一次），没有返回 null
    public string Moved() {
        StringBuilder sb = null;
        foreach (var kv in recs) {
            var r = kv.Value;
            if (r.Moved || !Changed(r)) continue;
            r.Moved = true;
            if (sb == null) sb = new StringBuilder(); else sb.Append(',');
            sb.Append(kv.Key);
        }
        return sb == null ? null : sb.ToString();
    }

    int Px(int x, int y) {
        if (x < 0) x = 0; if (y < 0) y = 0; if (x >= W) x = W - 1; if (y >= H) y = H - 1;
        int i = (y * W + x) * 4;
        return (Frame[i + 2] << 16) | (Frame[i + 1] << 8) | Frame[i];
    }
    static int Dist(int a, int b) {
        int dr = ((a >> 16) & 255) - ((b >> 16) & 255), dg = ((a >> 8) & 255) - ((b >> 8) & 255), db = (a & 255) - (b & 255);
        return dr * dr + dg * dg + db * db;
    }

    // 文字行的底色 = 行框外一圈取样里出现最多的颜色（量化到 16 级避免抗锯齿噪声）；
    // 字色 = 行框内离底色最远的那个取样点。返回 "rrggbb,rrggbb"。
    public string Colors(int x, int y, int w, int h) {
        var counts = new System.Collections.Generic.Dictionary<int, int>();
        var firstOf = new System.Collections.Generic.Dictionary<int, int>();
        int pad = Math.Max(2, h / 5);
        for (int k = 0; k <= 16; k++) {
            int sx = x + w * k / 16;
            int[] ps = { Px(sx, y - pad), Px(sx, y + h + pad) };
            foreach (var p in ps) Tally(counts, firstOf, p);
        }
        for (int k = 0; k <= 4; k++) {
            int sy = y + h * k / 4;
            Tally(counts, firstOf, Px(x - pad, sy)); Tally(counts, firstOf, Px(x + w + pad, sy));
        }
        int bestQ = 0, bestN = -1;
        foreach (var kv in counts) if (kv.Value > bestN) { bestN = kv.Value; bestQ = kv.Key; }
        int bg = firstOf[bestQ];
        int fg = bg, fd = -1;
        for (int j = 1; j < 8; j++) {
            int sy = y + h * j / 8;
            for (int i = 0; i <= 40; i++) {
                int p = Px(x + w * i / 40, sy);
                int d = Dist(p, bg);
                if (d > fd) { fd = d; fg = p; }
            }
        }
        return bg.ToString("x6") + "," + fg.ToString("x6");
    }
    static void Tally(System.Collections.Generic.Dictionary<int, int> c, System.Collections.Generic.Dictionary<int, int> f, int p) {
        int q = ((p >> 20) & 15) << 8 | ((p >> 12) & 15) << 4 | ((p >> 4) & 15);
        int n; c.TryGetValue(q, out n); c[q] = n + 1;
        if (!f.ContainsKey(q)) f[q] = p;
    }
}
"@

[StDpi]::Init()

# 不截屏、不加载 OCR：画两帧假画面，确认笔画下移会被认成滚动。ST_SELFTEST=1 时跑完就退出。
if ($env:ST_SELFTEST -eq '1') {
    $w = 260; $hh = 100
    $fake = [StCap]::new(0, 0, $w, $hh, 64)
    function New-GlyphFrame([int]$dx, [int]$dy) {
        $b = New-Object byte[] ($w * $hh * 4)
        for ($i = 0; $i -lt $b.Length; $i += 4) { $b[$i] = 230; $b[$i + 1] = 230; $b[$i + 2] = 230; $b[$i + 3] = 255 }
        for ($yy = 0; $yy -lt 12; $yy++) {
            for ($xx = 0; $xx -lt 140; $xx++) {
                if (($xx -band 3) -eq 0) { continue }
                $x = 30 + $xx; $y = 4 + $yy
                $i = ($y * $w + $x) * 4
                $b[$i] = 40; $b[$i + 1] = 40; $b[$i + 2] = 40; $b[$i + 3] = 255
            }
        }
        for ($yy = 0; $yy -lt 18; $yy++) {
            for ($xx = 0; $xx -lt 140; $xx++) {
                if (($xx -band 3) -eq 0) { continue }
                $x = 30 + $dx + $xx; $y = 24 + $dy + $yy
                if ($x -lt 0 -or $y -lt 0 -or $x -ge $w -or $y -ge $hh) { continue }
                $i = ($y * $w + $x) * 4
                $b[$i] = 16; $b[$i + 1] = 16; $b[$i + 2] = 16; $b[$i + 3] = 255
            }
        }
        return ,$b
    }
    $fake.UseFrame((New-GlyphFrame 0 0))
    $gid = $fake.Track(30, 24, 140, 18)
    $fid = $fake.Track(30, 4, 140, 12)
    $fake.UseFrame((New-GlyphFrame 0 28))
    $fol = $fake.Follow()
    if (-not $fol) { Write-Output 'SELFTEST_NO_SCROLL'; exit 2 }
    if ($fol -notmatch '"dy":(-?\d+)') { Write-Output "SELFTEST_BAD $fol"; exit 2 }
    $dy = [int]$Matches[1]
    if ($dy -lt 26 -or $dy -gt 30) { Write-Output "SELFTEST_DY $dy $fol"; exit 2 }
    if ($fol -notmatch "\b$gid\b") { Write-Output "SELFTEST_ID $fol"; exit 2 }
    if ($fol -match "\b$fid\b") { Write-Output "SELFTEST_FIXED $fol"; exit 2 }
    $fake.UseFrame((New-GlyphFrame 0 0))
    $back = $fake.Follow()
    if (-not $back -or $back -notmatch '"dy":(-?\d+)') { Write-Output "SELFTEST_NO_BACK $back"; exit 2 }
    $bdy = [int]$Matches[1]
    if ($bdy -lt -30 -or $bdy -gt -26) { Write-Output "SELFTEST_BACK $bdy $back"; exit 2 }
    Write-Output "SELFTEST_OK $fol back $back"
    exit 0
}

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]

# WinRT 的 IAsyncOperation 在 PowerShell 里要借 AsTask 转成 .NET Task 才能等
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, [Type]$t) {
    $task = $asTaskGeneric.MakeGenericMethod($t).Invoke($null, @($op))
    $null = $task.Wait(-1)
    $task.Result
}

function Emit($obj) { [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 8)); [Console]::Out.Flush() }

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($Lang))
$usedLang = $Lang
# 没装英文识别包时退回用户语言（中文包也能认拉丁字母，只是准确率差一截）
if ($null -eq $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages(); $usedLang = 'profile' }

Add-Type -AssemblyName System.Windows.Forms
$scr = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$cap = [StCap]::new($scr.X, $scr.Y, $scr.Width, $scr.Height, 64)

if ($null -eq $engine) { Emit @{ t = 'err'; msg = '本机没有可用的 OCR 识别语言包' }; exit 2 }
Emit @{ t = 'ready'; W = $cap.W; H = $cap.H; X = $cap.X; Y = $cap.Y; tile = $cap.Tile; cols = $cap.Cols; rows = $cap.Rows; lang = $usedLang }

# 不能用 [Console]::In.ReadLineAsync()：Console.In 是 SyncTextReader，它的 Async 版本其实同步阻塞，
# 截屏循环会卡死在第一次读命令上。自己包一个 StreamReader，读操作才真正走线程池。
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
$pending = $stdin.ReadLineAsync()
$paused = $false
$hold = 0

function Do-Ocr([int]$req, [int]$y0, [int]$y1, [string]$boxes) {
    $y0 = [Math]::Max(0, $y0); $y1 = [Math]::Min($cap.H, $y1)
    # 旧行在这一帧里字是不是原样（和识别同一帧），顺序同传进来的 id
    $olds = @()
    if ($boxes -and $boxes -ne '-') {
        foreach ($id in $boxes.Split(',')) { $olds += , $cap.Same([int]$id) }
    }
    $lines = @()
    if ($y1 - $y0 -ge 8) {
        $bytes = $cap.Strip($y0, $y1)
        $buf = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($bytes)
        $sb = [Windows.Graphics.Imaging.SoftwareBitmap]::CreateCopyFromBuffer($buf, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, $cap.W, $y1 - $y0)
        $res = Await ($engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])
        $sb.Dispose()
        foreach ($ln in $res.Lines) {
            $minX = 1e9; $minY = 1e9; $maxX = -1e9; $maxY = -1e9
            $ws = @()
            foreach ($w in $ln.Words) {
                $r = $w.BoundingRect
                $ws += , @{ s = $w.Text; x = [int]$r.X; w = [int][Math]::Ceiling($r.Width) }
                if ($r.X -lt $minX) { $minX = $r.X }; if ($r.Y -lt $minY) { $minY = $r.Y }
                if ($r.X + $r.Width -gt $maxX) { $maxX = $r.X + $r.Width }; if ($r.Y + $r.Height -gt $maxY) { $maxY = $r.Y + $r.Height }
            }
            $x = [int]$minX; $y = [int]$minY + $y0; $w2 = [int]($maxX - $minX); $h = [int]($maxY - $minY)
            $c = $cap.Colors($x, $y, $w2, $h).Split(',')
            # ws = 每个词的横向位置：layout.js 用它把同一行里隔得很远的几块字（导航栏）切开
            $lines += , @{ s = $ln.Text; x = $x; y = $y; w = $w2; h = $h; bg = $c[0]; fg = $c[1]; ws = $ws; id = $cap.Track($x, $y, $w2, $h) }
        }
    }
    Emit @{ t = 'ocr'; req = $req; y0 = $y0; y1 = $y1; lines = $lines; olds = $olds }
}

while ($true) {
    $t0 = [Environment]::TickCount
    try {
        while ($pending.IsCompleted) {
            $cmd = $pending.Result
            if ($null -eq $cmd -or $cmd -eq 'quit') { exit 0 }
            $pending = $stdin.ReadLineAsync()
            $p = $cmd.Trim().Split(' ')
            switch ($p[0]) {
                'pause' { $paused = $true }
                'resume' { $paused = $false }
                'ocr' { Do-Ocr ([int]$p[1]) ([int]$p[2]) ([int]$p[3]) $(if ($p.Count -gt 4) { $p[4] } else { '-' }) }
                'keep' { $cap.Keep($(if ($p.Count -gt 1) { $p[1] } else { '-' })) }
            }
        }
        if (-not $paused) {
            $ch = $cap.Grab()
            if ($null -ne $ch) {
                $fol = $cap.Follow()
                # 滚动这几帧不再逐行扫差值图：那是翻多了以后主进程和识别进程一起卡死的原因。
                # 字真的改了，等滚动停下来的下一帧再报。
                $mv = $null
                if (-not $fol) { $mv = $cap.Moved() } else { $hold = 10 }
                $line = '{"t":"frame","changed":[' + $ch + '],"moved":[' + $mv + ']}'
                if ($fol) { $line = '{"t":"frame","changed":[' + $ch + '],"moved":[' + $mv + '],"scroll":' + $fol + '}' }
                [Console]::Out.WriteLine($line); [Console]::Out.Flush()
            }
        }
    } catch {
        Emit @{ t = 'err'; msg = "$($_.Exception.Message)" }
    }
    # 静止大约 100ms 一帧；刚认出滚动就改成约 32ms，译文才贴着页面走。
    $want = $IntervalMs
    if ($hold -gt 0) { $want = 32; $hold-- }
    $left = $want - ([Environment]::TickCount - $t0)
    if ($left -gt 5) { $null = $pending.Wait($left) }
}
