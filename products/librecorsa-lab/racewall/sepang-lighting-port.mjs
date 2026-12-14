// Sepang's PBR materials already carry authored roughness and metalness.
// Keep the shared sky probe, shadow map, weather and wet-road shaders.
export function sepangLightingPort(once) {
  return {
    session: source => once(source,
      "const env = createGoldenHourEnvironment(renderer, scene, {",
      'const env = createGoldenHourEnvironment(renderer, scene, {\n      sepangHaze: trackId === "sepang_practice",'),
    material: source => once(source,
      '  if (!std.metalnessMap) std.metalness = METAL.test(name) ? Math.min(std.metalness, 0.6) : 0;',
      `  const reflection = std.userData.pitwallSepangReflection;
  // Only opaque PITWALL surfaces opt out of generic photogrammetry correction.
  if (!std.transparent && name.startsWith("Sepang_") && typeof reflection === "number" && Number.isFinite(reflection)) {
    std.envMapIntensity = Math.min(1.25, Math.max(0, reflection));
    return;
  }
  if (!std.metalnessMap) std.metalness = METAL.test(name) ? Math.min(std.metalness, 0.6) : 0;`),
    environment: source => once(once(source,
      "options: { physicalSky?: boolean; deferPhysicalSky?: boolean } = {}",
      "options: { physicalSky?: boolean; deferPhysicalSky?: boolean; sepangHaze?: boolean } = {}"),
      "    const baseFog = physicalSky?.aerialActive ? FOG_DENSITY * 0.28 : FOG_DENSITY;",
      `    // Humidity over the long straights. Let physical aerial perspective or rain
    // take over where available. Leave near-field light, exposure and headlights alone.
    const aerial = physicalSky?.aerialActive;
    const haze = options.sepangHaze
      ? (aerial ? .00024 : .00065) * (1 - .70 * nightShareOf(current.elevationDeg)) * (1 - current.rain)
      : 0;
    const baseFog = (aerial ? FOG_DENSITY * 0.28 : FOG_DENSITY) + haze;`),
  };
}
