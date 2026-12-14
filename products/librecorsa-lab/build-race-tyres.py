"""Original PITWALL wrap atlas. Build with Python, NumPy and Pillow."""
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFont

out = Path(__file__).parent / "racewall/media/tyres"
out.mkdir(exist_ok=True, parents=True)
rng = np.random.default_rng(20261213)
y, x = np.ogrid[:1024, :2048]
edge = np.minimum(y, 1024-y)
grain = rng.normal(0, 3, (1024,2048))
rubber = np.interp(edge,[0,50,130,167,182,193,214,280,512],[22,55,48,58,40,53,50,48,45])
rubber = rubber + grain + (np.sin(y*.19)*1.5 + rng.normal(0,1.5,(1024,1)))
for mode in ["slick","intermediate","wet"]:
    pixels = rubber.copy()
    if mode != "slick":
        wet = mode == "wet"
        period = 128 if wet else 64
        q = (x + (512-edge)*.55 + np.sin(y*.027)*4) % period
        trench = (q < (17 if wet else 8)) & (edge>188) & (edge<495)
        for row in ([235,308,400,491] if wet else [299,443]):
            trench |= np.broadcast_to(abs(edge-row)<(11 if wet else 5),q.shape)
        pixels[trench] *= .37
        pixels[np.roll(trench,2,0) & ~trench] += 10
    rgb = np.clip(pixels[:,:,None]+[-2,0,2],0,255).astype('uint8')
    Image.fromarray(rgb).save(out/f"pitwall-{mode}.webp",quality=88)
planes=[]
for label in ("SLICK","RAIN"):
    image=Image.new("L",(2048,128))
    d=ImageDraw.Draw(image)
    for y0 in (8,116):
        d.rectangle((0,y0,2047,y0+4),fill=226)
    for start in (0,1024):
        for k in range(4):
            a=start+60+30*k
            d.polygon([(a,98),(a+18,98),(a+46,30),(a+28,30)],fill=255)
        d.text((start+250,62),"PITWALL",font=ImageFont.load_default(88),anchor="lm",fill=255,stroke_width=2)
        d.text((start+680,62),label,font=ImageFont.load_default(58),anchor="lm",fill=245)
    planes.append(image)
Image.merge("RGB",(*planes,Image.new("L",(2048,128)))).save(out/"pitwall-art.webp",lossless=True)
