# 蓝牙耳机麦克风保活：录麦克风期间，往同一副耳机的输出端点一直送静音。
#
# 为什么：AirPods（蓝牙 HFP）只有上行（麦克风）、没有下行（往耳机放声音）时，开麦约 2.5 秒后就开始断流，
# 之后每 7 秒只送 2 秒左右的数据（WASAPI 直接实测：15 秒只收到 5 秒；dshow、Chromium 都一样）。
# 同时往它放声音（哪怕全是静音），15 秒收到 14.99 秒、最长空档 0.02 秒。通话软件一直有下行，所以碰不到这个问题。
#
# 用法：powershell -File bt-keepalive.ps1 -Match "<输出端点名里要包含的文字>"
#   stdout 先打一行：ok <端点名> / none <所有输出端点>；之后 stdin 关掉（或进程被杀）就停。
param([string]$Match)
[Console]::OutputEncoding = [Text.Encoding]::UTF8   # Node 按 UTF-8 读，默认 GBK 会让设备名变乱码
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Threading;
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class KaEnumCo {}
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IKaEnum { int EnumAudioEndpoints(int flow, int mask, out IKaCol c); }
[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IKaCol { int GetCount(out int n); int Item(int i, out IKaDev d); }
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IKaDev {
  int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
  int OpenPropertyStore(int access, out IKaProps ps);
}
[StructLayout(LayoutKind.Sequential)] struct KaKey { public Guid f; public int p; }
[StructLayout(LayoutKind.Sequential)] struct KaVar { public ushort vt, r1, r2, r3; public IntPtr p; public IntPtr p2; }
[ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IKaProps { int GetCount(out int c); int GetAt(int i, out KaKey k); int GetValue(ref KaKey k, out KaVar v); }
[ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IKaClient {
  int Initialize(int share, int flags, long dur, long per, IntPtr fmt, IntPtr sess);
  int GetBufferSize(out uint n); int GetStreamLatency(out long l); int GetCurrentPadding(out uint p);
  int IsFormatSupported(int share, IntPtr fmt, out IntPtr closest); int GetMixFormat(out IntPtr fmt);
  int GetDevicePeriod(out long a, out long b); int Start(); int Stop(); int Reset(); int SetEventHandle(IntPtr h);
  int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object o);
}
[ComImport, Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IKaRender { int GetBuffer(uint n, out IntPtr d); int ReleaseBuffer(uint n, uint flags); }
public static class BtKeep {
  static volatile bool stop;
  static Thread th;
  public static string Start(string match) {
    var en = (IKaEnum)new KaEnumCo(); IKaCol col; en.EnumAudioEndpoints(0, 1, out col);   // 0 = 输出，1 = 只要可用的
    int n; col.GetCount(out n); IKaDev dev = null; string name = null, all = "";
    for (int i = 0; i < n; i++) {
      IKaDev d; col.Item(i, out d); IKaProps ps; d.OpenPropertyStore(0, out ps);
      var k = new KaKey { f = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), p = 14 }; KaVar v; ps.GetValue(ref k, out v);
      var s = Marshal.PtrToStringUni(v.p) ?? ""; all += s + "; ";
      if (dev == null && s.IndexOf(match, StringComparison.OrdinalIgnoreCase) >= 0) { dev = d; name = s; }
    }
    if (dev == null) return "none " + all;
    var iid = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"); object o; dev.Activate(ref iid, 23, IntPtr.Zero, out o);
    var ac = (IKaClient)o; IntPtr fmt; ac.GetMixFormat(out fmt);
    int hr = ac.Initialize(0, 0, 2000000, 0, fmt, IntPtr.Zero);   // 共享模式、200ms 缓冲：和别的程序的声音照常混在一起
    if (hr != 0) return "error Initialize 0x" + hr.ToString("X8") + " " + name;
    uint size; ac.GetBufferSize(out size);
    var riid = new Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2"); object ro; ac.GetService(ref riid, out ro);
    var rc = (IKaRender)ro;
    IntPtr d0; if (rc.GetBuffer(size, out d0) == 0) rc.ReleaseBuffer(size, 2);   // 2 = AUDCLNT_BUFFERFLAGS_SILENT
    ac.Start();
    th = new Thread(() => {
      while (!stop) {
        Thread.Sleep(10);
        uint pad; if (ac.GetCurrentPadding(out pad) != 0) break;   // 耳机断开等：端点失效就退出
        uint f = size - pad; IntPtr d;
        if (f > 0 && rc.GetBuffer(f, out d) == 0) rc.ReleaseBuffer(f, 2);
      }
      try { ac.Stop(); } catch {}
    });
    th.IsBackground = true; th.Start();
    return "ok " + name;
  }
  public static void Stop() { stop = true; if (th != null) th.Join(500); }
}
'@
[Console]::Out.WriteLine([BtKeep]::Start($Match))
[Console]::Out.Flush()
while ($null -ne [Console]::In.ReadLine()) {}
[BtKeep]::Stop()
