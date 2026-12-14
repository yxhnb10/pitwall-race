// The managed pilot's only in-car track-limit call comes from the steward's
// room snapshot. This projection leaves the driving/telemetry inputs alone.
export function trackLimitHudHook(once) {
  return source => {
    let output = once(source, "  const telemetry = pilotRoom", "  const marshalTelemetry = pilotRoom");
    output = once(output, "  }} : sessionTelemetry;", `  }} : sessionTelemetry;
  const managedPilotLimits = drill.room?.managedSolo === true && drill.room.managedTrackLimits === true;
  const telemetry = managedPilotLimits && marshalTelemetry.trackLimits
    ? { ...marshalTelemetry, trackLimits: undefined } : marshalTelemetry;`);
    return once(output, "            offTrack={telemetry.offTrack}", "            offTrack={!managedPilotLimits && telemetry.offTrack}");
  };
}
