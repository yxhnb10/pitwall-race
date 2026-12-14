"""Apply the official client node conventions to the uncompressed PITWALL Sepang GLB."""
from pathlib import Path
from importlib.util import spec_from_file_location, module_from_spec
import sys

spec = spec_from_file_location("scenery", Path(__file__).with_name("build-sepang-scenery.py"))
scenery = module_from_spec(spec)
spec.loader.exec_module(scenery)


def export(source, target):
    doc, data = scenery.unpack(source)
    nodes = doc["nodes"]
    roots = doc["scenes"][doc.get("scene", 0)]["nodes"]
    if source.resolve() == target.resolve() or any(n["name"] == "Track_Surface_Road" for n in nodes):
        raise ValueError("Expected an unadapted Sepang input and a distinct output")
    for side, sign in (("Left", -1), ("Right", 1)):
        prefix = f"Track_Collider_Wall_SepangRunoffRail_{sign}_"
        rails = [i for i in roots if nodes[i]["name"].startswith(prefix)]
        if not rails or not all(nodes[i]["extras"]["collider"] == "wall" for i in rails):
            raise ValueError(f"Cannot identify {side} rail set")
        roots[:] = [i for i in roots if i not in rails]
        roots.append(len(nodes))
        nodes.append(dict(name=f"Track_Collider_Wall_{side}", children=rails))
    road, = [n["mesh"] for n in nodes if n["name"] == "Track_Collider_Road"]
    roots.append(len(nodes))
    nodes.append(dict(name="Track_Surface_Road", mesh=road, extras=dict(hidden=True, surface="road")))
    scenery.write(target, doc, bytearray(data))


if __name__ == "__main__":
    export(*map(Path, sys.argv[1:]))
