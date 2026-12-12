# Native helpers compiled at load time: Core Audio endpoint volume (COM),
# waveIn/waveOut capture and playback (winmm), and the DSP used for every
# measurement (peak, true peak, RMS, noise floor, BS.1770 loudness, dropouts).
# The DSP part is pure managed code, so it also runs (and is tested) off Windows.

$script:AudioRepairNativeSource = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace AudioRepair
{
    // ------------------------------------------------------------------ DSP
    public sealed class AudioStats
    {
        public int SampleRate;
        public double Seconds;
        public double PeakDbfs;
        public double TruePeakDbfs;
        public double RmsDbfs;
        public double NoiseFloorDbfs;
        public double ActiveLevelDbfs;
        public double LoudnessLufs;
        public double DcOffsetPct;
        public double ClipPct;
        public long ClipSamples;
        public int Dropouts;
        public bool DigitalSilence;
    }

    public static class Dsp
    {
        public const double FloorDb = -120.0;

        public static double Db(double linear)
        {
            return linear <= 1e-6 ? FloorDb : 20.0 * Math.Log10(linear);
        }

        public static float[] ToFloat(short[] s)
        {
            var f = new float[s.Length];
            for (int i = 0; i < s.Length; i++) f[i] = s[i] / 32768f;
            return f;
        }

        public static float[] Sine(int rate, double seconds, double freq, double amplitude, double phase)
        {
            int n = (int)(rate * seconds);
            var x = new float[n];
            for (int i = 0; i < n; i++) x[i] = (float)(amplitude * Math.Sin(2 * Math.PI * freq * i / rate + phase));
            return x;
        }

        public static short[] ToPcm16(float[] x)
        {
            var s = new short[x.Length];
            for (int i = 0; i < x.Length; i++)
            {
                double v = Math.Round(x[i] * 32767.0);
                if (v > 32767) v = 32767; if (v < -32768) v = -32768;
                s[i] = (short)v;
            }
            return s;
        }

        static double WindowRmsDb(float[] x, int start, int len)
        {
            double acc = 0;
            for (int i = start; i < start + len; i++) acc += (double)x[i] * x[i];
            return Db(Math.Sqrt(acc / len));
        }

        public static AudioStats Analyze(float[] x, int rate)
        {
            var st = new AudioStats();
            st.SampleRate = rate;
            st.Seconds = x.Length / (double)rate;
            if (x.Length == 0)
            {
                st.DigitalSilence = true;
                st.PeakDbfs = st.TruePeakDbfs = st.RmsDbfs = st.NoiseFloorDbfs = st.ActiveLevelDbfs = st.LoudnessLufs = FloorDb;
                return st;
            }

            double peak = 0, sum = 0, sumsq = 0; long clip = 0;
            for (int i = 0; i < x.Length; i++)
            {
                double v = x[i], a = Math.Abs(v);
                if (a > peak) peak = a;
                sum += v; sumsq += v * v;
                if (a >= 0.999) clip++;
            }
            st.PeakDbfs = Db(peak);
            st.RmsDbfs = Db(Math.Sqrt(sumsq / x.Length));
            st.DcOffsetPct = Math.Abs(sum / x.Length) * 100.0;
            st.ClipSamples = clip;
            st.ClipPct = 100.0 * clip / x.Length;
            // 1.5 LSB of 16-bit audio: nothing but digital zeros or dither.
            st.DigitalSilence = peak <= 1.5 / 32768.0;

            int win = Math.Max(1, rate / 20); // 50 ms windows
            var levels = new List<double>();
            for (int s = 0; s + win <= x.Length; s += win) levels.Add(WindowRmsDb(x, s, win));
            if (levels.Count == 0) levels.Add(st.RmsDbfs);
            levels.Sort();
            st.NoiseFloorDbfs = levels[(int)Math.Floor(0.10 * (levels.Count - 1))];
            st.ActiveLevelDbfs = levels[(int)Math.Floor(0.95 * (levels.Count - 1))];

            st.Dropouts = st.DigitalSilence ? 0 : CountDropouts(x, rate);
            st.TruePeakDbfs = Math.Max(st.PeakDbfs, Db(TruePeak(x)));
            st.LoudnessLufs = Loudness(x, rate);
            return st;
        }

        // A dropout is a run of >= 10 ms of exact digital zero with real signal
        // (above -50 dBFS) right before and right after it: audio that was cut
        // off mid-stream. Gates that fade to zero between words are not counted
        // because the signal next to them is quiet.
        public static int CountDropouts(float[] x, int rate)
        {
            int minRun = Math.Max(1, rate / 100);
            int ctx = Math.Max(1, rate / 200); // 5 ms of context each side
            int count = 0, i = 0;
            while (i < x.Length)
            {
                if (x[i] != 0f) { i++; continue; }
                int start = i;
                while (i < x.Length && x[i] == 0f) i++;
                int len = i - start;
                if (len < minRun) continue;
                if (start - ctx < 0 || i + ctx > x.Length) continue;
                if (WindowRmsDb(x, start - ctx, ctx) > -50 && WindowRmsDb(x, i, ctx) > -50) count++;
            }
            return count;
        }

        // 4x oversampled peak (windowed sinc), the ITU-R BS.1770-4 annex 2 approach.
        public static double TruePeak(float[] x)
        {
            const int N = 16;
            double peak = 0;
            for (int i = 0; i < x.Length; i++) { double a = Math.Abs(x[i]); if (a > peak) peak = a; }
            var coef = new double[4, 2 * N + 1];
            for (int p = 1; p < 4; p++)
                for (int j = -N; j <= N; j++)
                {
                    double t = j + p / 4.0;
                    double sinc = Math.Abs(t) < 1e-12 ? 1.0 : Math.Sin(Math.PI * t) / (Math.PI * t);
                    double w = 0.5 * (1 + Math.Cos(Math.PI * t / (N + 1)));
                    coef[p, j + N] = sinc * w;
                }
            for (int n = N; n < x.Length - N; n++)
                for (int p = 1; p < 4; p++)
                {
                    double y = 0;
                    for (int j = -N; j <= N; j++) y += x[n - j] * coef[p, j + N];
                    double a = Math.Abs(y);
                    if (a > peak) peak = a;
                }
            return peak;
        }

        static void Biquad(float[] input, double[] output, double b0, double b1, double b2, double a1, double a2)
        {
            double x1 = 0, x2 = 0, y1 = 0, y2 = 0;
            for (int i = 0; i < input.Length; i++)
            {
                double x0 = input[i];
                double y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
                x2 = x1; x1 = x0; y2 = y1; y1 = y0;
                output[i] = y0;
            }
        }

        // Integrated loudness (ITU-R BS.1770 / EBU R128) of a mono signal, in LUFS.
        public static double Loudness(float[] x, int rate)
        {
            if (x.Length < rate * 0.4) return FloorDb;
            // K-weighting, coefficients derived for any sample rate as in libebur128.
            // Stage 1: high shelf (+4 dB above ~1.7 kHz)
            double f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
            double K = Math.Tan(Math.PI * f0 / rate);
            double Vh = Math.Pow(10.0, G / 20.0), Vb = Math.Pow(Vh, 0.4996667741545416);
            double a0 = 1.0 + K / Q + K * K;
            var s1 = new double[x.Length];
            Biquad(x, s1, (Vh + Vb * K / Q + K * K) / a0, 2.0 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0,
                   2.0 * (K * K - 1.0) / a0, (1.0 - K / Q + K * K) / a0);
            // Stage 2: RLB high pass (~38 Hz)
            f0 = 38.13547087602444; Q = 0.5003270373238773;
            K = Math.Tan(Math.PI * f0 / rate);
            a0 = 1.0 + K / Q + K * K;
            var s1f = new float[x.Length];
            for (int i = 0; i < x.Length; i++) s1f[i] = (float)s1[i];
            var s2 = new double[x.Length];
            Biquad(s1f, s2, 1.0, -2.0, 1.0, 2.0 * (K * K - 1.0) / a0, (1.0 - K / Q + K * K) / a0);

            int block = (int)(0.4 * rate), step = (int)(0.1 * rate);
            var z = new List<double>();
            for (int s = 0; s + block <= s2.Length; s += step)
            {
                double acc = 0;
                for (int i = s; i < s + block; i++) acc += s2[i] * s2[i];
                z.Add(acc / block);
            }
            Func<double, double> lufs = ms => ms <= 0 ? FloorDb : -0.691 + 10 * Math.Log10(ms);
            var abs = z.FindAll(v => lufs(v) > -70);
            if (abs.Count == 0) return FloorDb;
            double mean = 0; foreach (var v in abs) mean += v; mean /= abs.Count;
            double rel = lufs(mean) - 10;
            var gated = abs.FindAll(v => lufs(v) > rel);
            if (gated.Count == 0) return FloorDb;
            mean = 0; foreach (var v in gated) mean += v; mean /= gated.Count;
            return lufs(mean);
        }

        public static void WriteWav(string path, short[] s, int rate)
        {
            using (var fs = new FileStream(path, FileMode.Create))
            using (var w = new BinaryWriter(fs))
            {
                w.Write(new[] { 'R', 'I', 'F', 'F' }); w.Write(36 + s.Length * 2);
                w.Write(new[] { 'W', 'A', 'V', 'E', 'f', 'm', 't', ' ' }); w.Write(16);
                w.Write((short)1); w.Write((short)1); w.Write(rate); w.Write(rate * 2);
                w.Write((short)2); w.Write((short)16);
                w.Write(new[] { 'd', 'a', 't', 'a' }); w.Write(s.Length * 2);
                foreach (var v in s) w.Write(v);
            }
        }
    }

    // ------------------------------------------------------------ Core Audio
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    internal class MMDeviceEnumeratorCom { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
        [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
        [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
        [PreserveSig] int OpenPropertyStore(int access, out IntPtr store);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetState(out int state);
    }

    [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioEndpointVolume
    {
        [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
        [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
        [PreserveSig] int GetChannelCount(out uint count);
        [PreserveSig] int SetMasterVolumeLevel(float levelDb, ref Guid ctx);
        [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid ctx);
        [PreserveSig] int GetMasterVolumeLevel(out float levelDb);
        [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
        [PreserveSig] int SetChannelVolumeLevel(uint ch, float levelDb, ref Guid ctx);
        [PreserveSig] int SetChannelVolumeLevelScalar(uint ch, float level, ref Guid ctx);
        [PreserveSig] int GetChannelVolumeLevel(uint ch, out float levelDb);
        [PreserveSig] int GetChannelVolumeLevelScalar(uint ch, out float level);
        [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
        [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
        [PreserveSig] int GetVolumeStepInfo(out uint step, out uint count);
        [PreserveSig] int VolumeStepUp(ref Guid ctx);
        [PreserveSig] int VolumeStepDown(ref Guid ctx);
        [PreserveSig] int QueryHardwareSupport(out uint mask);
        [PreserveSig] int GetVolumeRange(out float minDb, out float maxDb, out float incDb);
    }

    public sealed class EndpointVolume
    {
        public string Id;
        public bool Muted;
        public double Scalar;
        public double LevelDb;
        public double MinDb;
        public double MaxDb;
    }

    public static class CoreAudio
    {
        // dataFlow: 0 = render, 1 = capture. role: 0 = console, 1 = multimedia, 2 = communications.
        public static string GetDefaultId(int dataFlow, int role)
        {
            var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
            IMMDevice dev;
            if (en.GetDefaultAudioEndpoint(dataFlow, role, out dev) != 0 || dev == null) return null;
            string id;
            return dev.GetId(out id) == 0 ? id : null;
        }

        static IAudioEndpointVolume Open(string id)
        {
            var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
            IMMDevice dev;
            int hr = en.GetDevice(id, out dev);
            if (hr != 0 || dev == null) throw new InvalidOperationException("Endpoint not found: " + id + " (0x" + hr.ToString("X8") + ")");
            var iid = typeof(IAudioEndpointVolume).GUID;
            object o;
            hr = dev.Activate(ref iid, 23 /* CLSCTX_ALL */, IntPtr.Zero, out o);
            if (hr != 0) throw new InvalidOperationException("Cannot open endpoint volume (0x" + hr.ToString("X8") + ")");
            return (IAudioEndpointVolume)o;
        }

        public static EndpointVolume Get(string id)
        {
            var v = Open(id);
            var r = new EndpointVolume { Id = id };
            bool m; float s, d, mn, mx, inc;
            v.GetMute(out m); r.Muted = m;
            v.GetMasterVolumeLevelScalar(out s); r.Scalar = s;
            v.GetMasterVolumeLevel(out d); r.LevelDb = d;
            v.GetVolumeRange(out mn, out mx, out inc); r.MinDb = mn; r.MaxDb = mx;
            return r;
        }

        public static void SetMute(string id, bool mute)
        {
            var g = Guid.Empty;
            Check(Open(id).SetMute(mute, ref g), "SetMute");
        }

        public static void SetScalar(string id, double level)
        {
            var g = Guid.Empty;
            Check(Open(id).SetMasterVolumeLevelScalar((float)Math.Max(0, Math.Min(1, level)), ref g), "SetMasterVolumeLevelScalar");
        }

        public static void SetLevelDb(string id, double levelDb)
        {
            var v = Open(id);
            float mn, mx, inc; v.GetVolumeRange(out mn, out mx, out inc);
            var g = Guid.Empty;
            Check(v.SetMasterVolumeLevel((float)Math.Max(mn, Math.Min(mx, levelDb)), ref g), "SetMasterVolumeLevel");
        }

        static void Check(int hr, string what)
        {
            if (hr != 0) throw new InvalidOperationException(what + " failed (0x" + hr.ToString("X8") + ")");
        }
    }

    // ------------------------------------------------- winmm capture/playback
    public sealed class WaveDevice { public int Index; public string Name; }

    public static class Wave
    {
        [StructLayout(LayoutKind.Sequential)]
        struct WAVEFORMATEX { public ushort wFormatTag, nChannels; public uint nSamplesPerSec, nAvgBytesPerSec; public ushort nBlockAlign, wBitsPerSample, cbSize; }

        [StructLayout(LayoutKind.Sequential)]
        struct WAVEHDR { public IntPtr lpData; public uint dwBufferLength, dwBytesRecorded; public IntPtr dwUser; public uint dwFlags, dwLoops; public IntPtr lpNext, reserved; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WAVEINCAPS { public ushort wMid, wPid; public uint vDriverVersion; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname; public uint dwFormats; public ushort wChannels, wReserved1; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WAVEOUTCAPS { public ushort wMid, wPid; public uint vDriverVersion; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname; public uint dwFormats; public ushort wChannels, wReserved1; public uint dwSupport; }

        [DllImport("winmm.dll")] static extern int waveInGetNumDevs();
        [DllImport("winmm.dll", CharSet = CharSet.Unicode, EntryPoint = "waveInGetDevCapsW")] static extern int waveInGetDevCaps(UIntPtr id, ref WAVEINCAPS caps, int size);
        [DllImport("winmm.dll")] static extern int waveInOpen(out IntPtr h, int dev, ref WAVEFORMATEX fmt, IntPtr cb, IntPtr inst, int flags);
        [DllImport("winmm.dll")] static extern int waveInPrepareHeader(IntPtr h, IntPtr hdr, int size);
        [DllImport("winmm.dll")] static extern int waveInUnprepareHeader(IntPtr h, IntPtr hdr, int size);
        [DllImport("winmm.dll")] static extern int waveInAddBuffer(IntPtr h, IntPtr hdr, int size);
        [DllImport("winmm.dll")] static extern int waveInStart(IntPtr h);
        [DllImport("winmm.dll")] static extern int waveInReset(IntPtr h);
        [DllImport("winmm.dll")] static extern int waveInClose(IntPtr h);

        [DllImport("winmm.dll")] static extern int waveOutGetNumDevs();
        [DllImport("winmm.dll", CharSet = CharSet.Unicode, EntryPoint = "waveOutGetDevCapsW")] static extern int waveOutGetDevCaps(UIntPtr id, ref WAVEOUTCAPS caps, int size);
        [DllImport("winmm.dll")] static extern int waveOutOpen(out IntPtr h, int dev, ref WAVEFORMATEX fmt, IntPtr cb, IntPtr inst, int flags);
        [DllImport("winmm.dll")] static extern int waveOutPrepareHeader(IntPtr h, IntPtr hdr, int size);
        [DllImport("winmm.dll")] static extern int waveOutUnprepareHeader(IntPtr h, IntPtr hdr, int size);
        [DllImport("winmm.dll")] static extern int waveOutWrite(IntPtr h, IntPtr hdr, int size);
        [DllImport("winmm.dll")] static extern int waveOutReset(IntPtr h);
        [DllImport("winmm.dll")] static extern int waveOutClose(IntPtr h);

        public const int WaveMapper = -1;

        public static string ErrorText(int code)
        {
            switch (code)
            {
                case 0: return "ok";
                case 1: return "unspecified driver error";
                case 2: return "device id out of range";
                case 4: return "device already in use (possibly held in exclusive mode by another app)";
                case 6: return "no driver installed";
                case 7: return "out of memory";
                case 32: return "format not supported";
                case 999: return "timed out waiting for the device (driver stalled)";
                default: return "winmm error " + code;
            }
        }

        public static List<WaveDevice> InputDevices()
        {
            var list = new List<WaveDevice>();
            int n = waveInGetNumDevs();
            for (int i = 0; i < n; i++)
            {
                var c = new WAVEINCAPS();
                if (waveInGetDevCaps((UIntPtr)(uint)i, ref c, Marshal.SizeOf(c)) == 0) list.Add(new WaveDevice { Index = i, Name = c.szPname });
            }
            return list;
        }

        public static List<WaveDevice> OutputDevices()
        {
            var list = new List<WaveDevice>();
            int n = waveOutGetNumDevs();
            for (int i = 0; i < n; i++)
            {
                var c = new WAVEOUTCAPS();
                if (waveOutGetDevCaps((UIntPtr)(uint)i, ref c, Marshal.SizeOf(c)) == 0) list.Add(new WaveDevice { Index = i, Name = c.szPname });
            }
            return list;
        }

        static WAVEFORMATEX Pcm16Mono(int rate)
        {
            return new WAVEFORMATEX { wFormatTag = 1, nChannels = 1, nSamplesPerSec = (uint)rate, nAvgBytesPerSec = (uint)(rate * 2), nBlockAlign = 2, wBitsPerSample = 16, cbSize = 0 };
        }

        static uint ReadFlags(IntPtr hdr) { return (uint)Marshal.ReadInt32(hdr, (int)Marshal.OffsetOf(typeof(WAVEHDR), "dwFlags")); }

        // Records mono 16-bit audio. device = -1 for the Windows default input.
        // Returns the error code (0 = ok); samples receives what was captured.
        public static int Record(int device, double seconds, int rate, out short[] samples)
        {
            samples = new short[0];
            var fmt = Pcm16Mono(rate);
            IntPtr h;
            int rc = waveInOpen(out h, device, ref fmt, IntPtr.Zero, IntPtr.Zero, 0);
            if (rc != 0) return rc;
            int bytes = (int)(rate * seconds) * 2;
            int hsz = Marshal.SizeOf(typeof(WAVEHDR));
            IntPtr data = Marshal.AllocHGlobal(bytes), hdr = Marshal.AllocHGlobal(hsz);
            try
            {
                var wh = new WAVEHDR { lpData = data, dwBufferLength = (uint)bytes };
                Marshal.StructureToPtr(wh, hdr, false);
                if ((rc = waveInPrepareHeader(h, hdr, hsz)) != 0) return rc;
                if ((rc = waveInAddBuffer(h, hdr, hsz)) != 0) return rc;
                if ((rc = waveInStart(h)) != 0) return rc;
                var deadline = DateTime.UtcNow.AddSeconds(seconds + 4);
                while ((ReadFlags(hdr) & 1) == 0 && DateTime.UtcNow < deadline) Thread.Sleep(20);
                bool done = (ReadFlags(hdr) & 1) != 0;
                waveInReset(h);
                var got = (WAVEHDR)Marshal.PtrToStructure(hdr, typeof(WAVEHDR));
                int n = (int)got.dwBytesRecorded / 2;
                samples = new short[n];
                if (n > 0) Marshal.Copy(data, samples, 0, n);
                waveInUnprepareHeader(h, hdr, hsz);
                return done ? 0 : 999;
            }
            finally
            {
                waveInClose(h);
                Marshal.FreeHGlobal(hdr); Marshal.FreeHGlobal(data);
            }
        }

        // Plays mono 16-bit audio on one output (device = -1 for the default) and waits for the end.
        public static int Play(int device, short[] samples, int rate)
        {
            var fmt = Pcm16Mono(rate);
            IntPtr h;
            int rc = waveOutOpen(out h, device, ref fmt, IntPtr.Zero, IntPtr.Zero, 0);
            if (rc != 0) return rc;
            int bytes = samples.Length * 2;
            int hsz = Marshal.SizeOf(typeof(WAVEHDR));
            IntPtr data = Marshal.AllocHGlobal(bytes), hdr = Marshal.AllocHGlobal(hsz);
            try
            {
                Marshal.Copy(samples, 0, data, samples.Length);
                var wh = new WAVEHDR { lpData = data, dwBufferLength = (uint)bytes };
                Marshal.StructureToPtr(wh, hdr, false);
                if ((rc = waveOutPrepareHeader(h, hdr, hsz)) != 0) return rc;
                if ((rc = waveOutWrite(h, hdr, hsz)) != 0) return rc;
                var deadline = DateTime.UtcNow.AddSeconds(samples.Length / (double)rate + 4);
                while ((ReadFlags(hdr) & 1) == 0 && DateTime.UtcNow < deadline) Thread.Sleep(20);
                bool done = (ReadFlags(hdr) & 1) != 0;
                waveOutReset(h);
                waveOutUnprepareHeader(h, hdr, hsz);
                return done ? 0 : 999;
            }
            finally
            {
                waveOutClose(h);
                Marshal.FreeHGlobal(hdr); Marshal.FreeHGlobal(data);
            }
        }
    }
}
'@

if (-not ('AudioRepair.Dsp' -as [type])) {
    Add-Type -TypeDefinition $script:AudioRepairNativeSource -Language CSharp
}
