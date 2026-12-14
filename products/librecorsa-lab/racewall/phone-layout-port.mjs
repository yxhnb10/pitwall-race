// A phone that reports a desktop-sized viewport (foldables, embedded frames, unusual DPR) must
// still get the compact HUD: the touch pads are what the driver actually uses.
export const phoneLayoutHooks = once => ({
  // The lap board, the mirror and the X-MODE pill are large-screen widgets: a touch device that
  // reports a desktop-sized viewport must keep them off, or they cover the road.
  board: source => once(source,
    'const LARGE_QUERY = "(min-width: 80rem) and (min-height: 45rem)";',
    'const LARGE_QUERY = "(min-width: 80rem) and (min-height: 45rem) and (pointer: fine)";'),
  css: source => once(source,
    `/* Phones either way up (narrow or short viewports): the compact sizes, as dense as a mobile racer's menus and HUD */
@custom-variant phone {
  @media (max-width: 40rem) {
    @slot;
  }
  @media (max-height: 32rem) {
    @slot;
  }
}`,
    `/* Phones either way up (narrow or short viewports): the compact sizes, as dense as a mobile racer's menus and HUD.
   Touch devices stay compact even when the viewport reports desktop measurements. */
@custom-variant phone {
  @media (max-width: 40rem) {
    @slot;
  }
  @media (max-height: 32rem) {
    @slot;
  }
  @media (pointer: coarse) and (max-height: 50rem) {
    @slot;
  }
}`),
  query: source => once(source,
    'const PHONE_QUERY = "(max-width: 639px), (max-height: 479px)";',
    'const PHONE_QUERY = "(max-width: 639px), (max-height: 479px), (pointer: coarse) and (max-height: 800px)";'),
});
