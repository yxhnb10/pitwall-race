export function whiteLinePaintHooks(once) {
  const edit = (code, changes) => changes.reduce((text, [a, b]) => once(text, a, b), code);
  return {
    scene: code => edit(code, [
      ['import * as THREE from "three";', 'import * as THREE from "three";\nimport { buildWhiteLinePaint, conformWhiteLinePaint, disposeWhiteLinePaint } from "@pitwall/white-line-paint";'],
      ['  seatRacingLine: (ground: GroundQuery) => void;', '  seatRacingLine: (ground: GroundQuery) => void;\n  disposeWhiteLinePaint: () => void;'],
      ['  sceneGroup.add(fallbackGroup);', '  sceneGroup.add(fallbackGroup);\n  const whiteLinePaint = buildWhiteLinePaint(track);\n  sceneGroup.add(whiteLinePaint);'],
      ['  const seatRacingLine = (ground: GroundQuery) => {', '  const seatRacingLine = (ground: GroundQuery) => {\n    conformWhiteLinePaint(whiteLinePaint, ground);'],
      ['    seatRacingLine,', '    seatRacingLine,\n    disposeWhiteLinePaint: () => disposeWhiteLinePaint(whiteLinePaint),'],
    ]),
    driver: code => edit(code, [
      ['      trackRoot = root;', `      trackRoot = root;
      if (trackId === "sepang_practice") root.traverse(node => {
        if (node.name === "Track_Left_White_Line" || node.name === "Track_Right_White_Line") node.visible = false;
      });`],
      ['      floorSparks.dispose();', '      floorSparks.dispose();\n      builtCircuit.disposeWhiteLinePaint();'],
    ]),
  };
}
