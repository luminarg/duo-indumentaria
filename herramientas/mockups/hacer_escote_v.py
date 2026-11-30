"""Plantilla de mockup Duo con escote en V, a partir de la de cuello redondo.

La foto es de una remera de cuello redondo. Para el escote en V:
1. Se borra el cuello redondo de la foto (sombras y costura del ribete) con
   inpaint, así no se marca una curva sobre el pecho.
2. La V se ubica exactamente donde cae la V del molde: se pasan los puntos del
   escote del molde (frente) por la misma malla con la que se pega el diseño.
3. Ribete: una banda del ancho del ribete alrededor de la V (trim_cuello).
   Abertura: lo de adentro de la V (se ve el interior de la espalda, un poco
   más oscuro). Cuerpo: prenda − mangas − abertura.
4. Sombras nuevas: una línea suave en la costura del ribete y la sombra del
   interior.

Uso:
  python hacer_escote_v.py public/mockups/remera_duo public/mockups/remera_duo_v escote.json
  (escote.json: lista [x, y] en px de la plantilla, de un hombro al otro pasando por el vértice)
"""

import json
import shutil
import sys
from pathlib import Path

import cv2  # y shapely (pip install shapely)
import numpy as np
from PIL import Image

RIB_PX = 40  # ancho del ribete en la foto (≈ 20 mm)


def alpha(path):
    return np.array(Image.open(path).convert("RGBA"))[..., 3] > 127


def save_mask(path, m):
    a = np.zeros(m.shape + (4,), np.uint8)
    a[..., :3] = 255
    a[..., 3] = np.clip(cv2.GaussianBlur(m.astype(np.float32), (0, 0), 0.8) * 255, 0, 255).astype(np.uint8)
    Image.fromarray(a, "RGBA").save(path, optimize=True)


def main(src, dst, neck_json):
    src, dst = Path(src), Path(dst)
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(src, dst)
    d = dst / "frente"
    pts = np.array(json.loads(Path(neck_json).read_text()), np.float32)
    garment = alpha(d / "garment.png")
    sleeves = alpha(d / "smart_1.png") | alpha(d / "smart_2.png")
    H, W = garment.shape

    # Abertura: la V cerrada por arriba (hasta el borde de la imagen).
    poly = np.vstack([pts, [[pts[-1][0], 0], [pts[0][0], 0]]]).astype(np.int32)
    opening = np.zeros((H, W), np.uint8)
    cv2.fillPoly(opening, [poly], 1, lineType=cv2.LINE_AA)
    opening = (opening > 0) & garment

    # Ribete: banda alrededor de la V, con la punta en ángulo (como se cose).
    from shapely.geometry import Polygon

    outer = Polygon(poly).buffer(RIB_PX, join_style="mitre", mitre_limit=6)
    grown_u8 = np.zeros((H, W), np.uint8)
    cv2.fillPoly(grown_u8, [np.array(outer.exterior.coords, np.int32)], 1, lineType=cv2.LINE_AA)
    grown = grown_u8 > 0
    rib = grown & ~opening & garment & ~sleeves
    body = garment & ~sleeves & ~opening

    # Sombras: borrar el cuello redondo de la foto.
    tex_img = Image.open(d / "tex_0.png").convert("RGBA")
    tex = np.array(tex_img)
    old_neck = (alpha(src / "frente" / "trim_cuello.png") | (garment & ~alpha(src / "frente" / "smart_0.png") & ~sleeves))
    zone = cv2.dilate(old_neck.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))) > 0
    zone &= garment
    rgb = cv2.cvtColor(tex[..., :3], cv2.COLOR_RGB2BGR)
    fixed = cv2.inpaint(rgb, zone.astype(np.uint8) * 255, 25, cv2.INPAINT_TELEA)
    fixed = cv2.GaussianBlur(fixed, (0, 0), 3) * zone[..., None] + rgb * (~zone[..., None])
    out = cv2.cvtColor(fixed.astype(np.uint8), cv2.COLOR_BGR2RGB).astype(np.float32)

    # Costura del ribete (línea suave en el borde de afuera) y sombra del interior.
    edge = (cv2.dilate(rib.astype(np.uint8), np.ones((3, 3))) > 0) & ~rib & ~opening & garment
    edge_soft = cv2.GaussianBlur(edge.astype(np.float32), (0, 0), 1.6)
    out *= (1 - 0.18 * edge_soft)[..., None]
    inner = cv2.GaussianBlur(opening.astype(np.float32), (0, 0), 6)
    out *= (1 - 0.28 * inner)[..., None]
    tex[..., :3] = np.clip(out, 0, 255).astype(np.uint8)
    Image.fromarray(tex, "RGBA").save(d / "tex_0.png", optimize=True)

    save_mask(d / "trim_cuello.png", rib)
    save_mask(d / "smart_0.png", body)
    print("escote V:", int(opening.sum()), "px abertura,", int(rib.sum()), "px ribete")


if __name__ == "__main__":
    main(*sys.argv[1:4])
