// The rear-view mirror is a driving aid, not the view: a touch screen gives it less of the road.
export const driverViewPort = once => ({
  mirror: source => once(source,
    `  const w = Math.round(Math.min(460, Math.max(260, viewW * 0.26)));`,
    `  const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  // Landscape phones are 2:1 or flatter: the mirror keeps a lane width, not a quarter of the screen.
  const flat = touch && _viewH <= 440;
  const w = touch
    ? Math.round(Math.min(flat ? 210 : 300, Math.max(flat ? 132 : 170, viewW * (flat ? .13 : .17))))
    : Math.round(Math.min(460, Math.max(260, viewW * 0.26)));`),
});
