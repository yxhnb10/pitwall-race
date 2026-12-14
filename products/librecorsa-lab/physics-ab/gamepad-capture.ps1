param(
    [ValidateRange(0, 3)][int]$Slot = 0,
    [ValidateRange(1, 15)][int]$Seconds = 8,
    [string]$Output
)

# Windows XInput enumeration and input only. No motor command or game settings changes.
$ErrorActionPreference = 'Stop'
if (-not ('PitwallRacingPadCapture' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class PitwallRacingPadCapture {
    [StructLayout(LayoutKind.Sequential)]
    public struct Pad {
        public ushort Buttons;
        public byte LT, RT;
        public short LX, LY, RX, RY;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct State { public uint Packet; public Pad Pad; }
    [StructLayout(LayoutKind.Sequential)]
    public struct Vibration { public ushort Left, Right; }
    [StructLayout(LayoutKind.Sequential)]
    public struct Caps {
        public byte Type, Subtype;
        public ushort Flags;
        public Pad Pad;
        public Vibration Vibration;
    }
    [DllImport("xinput1_4.dll")]
    public static extern uint XInputGetState(uint slot, out State state);
    [DllImport("xinput1_4.dll")]
    public static extern uint XInputGetCapabilities(uint slot, uint flags, out Caps caps);

    public class Sample {
        public double timeMs { get; set; }
        public uint packet { get; set; }
        public double lx { get; set; }
        public double ly { get; set; }
        public double rx { get; set; }
        public double ry { get; set; }
        public double lt { get; set; }
        public double rt { get; set; }
        public ushort dpad { get; set; }
    }
    private static double Axis(short raw) { return raw < 0 ? raw / 32768.0 : raw / 32767.0; }
    public static Sample[] Capture(uint slot, int seconds) {
        var samples = new List<Sample>(seconds * 125);
        var timer = Stopwatch.StartNew();
        for (double next = 0; timer.Elapsed.TotalSeconds < seconds; next += 8) {
            while (timer.Elapsed.TotalMilliseconds + 0.5 < next) Thread.Sleep(1);
            if (timer.Elapsed.TotalSeconds >= seconds) break;
            State state;
            if (XInputGetState(slot, out state) == 0) {
                var p = state.Pad;
                samples.Add(new Sample {
                    timeMs = Math.Round(timer.Elapsed.TotalMilliseconds, 3), packet = state.Packet,
                    lx = Axis(p.LX), ly = Axis(p.LY), rx = Axis(p.RX), ry = Axis(p.RY),
                    lt = p.LT / 255.0, rt = p.RT / 255.0, dpad = (ushort)(p.Buttons & 15)
                });
            }
            if (next < timer.Elapsed.TotalMilliseconds - 8) next = timer.Elapsed.TotalMilliseconds;
        }
        return samples.ToArray();
    }
}
'@
}

$caps = New-Object PitwallRacingPadCapture+Caps
$capStatus = [PitwallRacingPadCapture]::XInputGetCapabilities($Slot, 0, [ref]$caps)
if ($capStatus -ne 0) { throw "XInput slot $Slot capabilities unavailable (status $capStatus)." }
$samples = @([PitwallRacingPadCapture]::Capture($Slot, $Seconds))
if ($samples.Count -eq 0) { throw "XInput slot $Slot returned no input samples." }

$lx = $samples | Measure-Object -Property lx -Minimum -Maximum
$ly = $samples | Measure-Object -Property ly -Minimum -Maximum
$rt = $samples | Measure-Object -Property rt -Maximum
$lt = $samples | Measure-Object -Property lt -Maximum
$dpad = @($samples.dpad | Sort-Object -Unique)
$packets = @($samples.packet | Sort-Object -Unique).Count
$observed = [ordered]@{
    cameraOrMenuButtonsExcluded = $true
    inputsChanged = ($packets -gt 1)
    steerFullLeft = ($lx.Minimum -le -0.8)
    steerFullRight = ($lx.Maximum -ge 0.8)
    leftTrigger = ($lt.Maximum -ge 0.25)
    rightTrigger = ($rt.Maximum -ge 0.25)
    dpad = @($dpad | Where-Object { $_ -ne 0 }).Count -gt 0
}
$summary = [ordered]@{
    slot = $Slot
    durationS = $Seconds
    samples = $samples.Count
    distinctPacketNumbers = $packets
    lxMin = $lx.Minimum
    lxMax = $lx.Maximum
    lyMin = $ly.Minimum
    lyMax = $ly.Maximum
    ltMax = $lt.Maximum
    rtMax = $rt.Maximum
    dpadMasks = $dpad
    reportedMotorCapabilities = @($caps.Vibration.Left, $caps.Vibration.Right)
    motorCommanded = $false
    observed = $observed
}
if ($Output) {
    $out = [IO.Path]::GetFullPath($Output)
    $payload = [ordered]@{version=1; source='Windows XInput'; summary=$summary; samples=$samples}
    [IO.File]::WriteAllText($out, ($payload | ConvertTo-Json -Depth 7 -Compress), [Text.UTF8Encoding]::new($false))
}
$summary | ConvertTo-Json -Depth 5 -Compress
