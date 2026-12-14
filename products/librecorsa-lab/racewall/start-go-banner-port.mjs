// The five start lights going out already say "go": drop the duplicate banner and keep the
// reaction readout, which is the only new information in it.
const GO_IF = /  if \(startBanner\?\.kind === "go"[\s\S]*?\n  }\n/;

export const startGoBannerPort = {
  probe(source) {
    return source.replace("<span className=\"lc-disp", "<span data-pitwall-probe=\"1\" className=\"lc-disp");
  },
  go(source) {
    if (!GO_IF.test(source)) throw Error("StartLights: go banner block not found");
    return source.replace(GO_IF, () =>
      '  if (startBanner?.kind === "go" && race?.phase === "racing" && faded !== `go${startBanner.id}`) {\n' +
      "    return (\n" +
      '      <div className="flex flex-col items-center gap-2">\n' +
      "        {reactionPill}\n" +
      "      </div>\n" +
      "    );\n" +
      "  }\n");
  },
};
