#!/usr/bin/env python3
"""Side-by-side boards for review: BEFORE (old renderer) | AFTER (new) [| Gmail reference].

    python3 scripts/render/compare.py <before.png> <after.png> [gmail.jpg] -o board.png --title "fx:06 newsletter"

Each panel is scaled to the same height (cropped to --max-height first, so long emails stay
comparable at the top), labelled, and laid out left to right on a neutral background. Used for
docs/RENDERING.md scorecards and the report; real-mail boards stay in .render-corpus/ (git-ignored).
"""
import argparse
from PIL import Image, ImageDraw, ImageFont

ap = argparse.ArgumentParser()
ap.add_argument('panels', nargs='+')
ap.add_argument('-o', '--out', required=True)
ap.add_argument('--labels', default='Before,After,Gmail')
ap.add_argument('--title', default='')
ap.add_argument('--max-height', type=int, default=1700)
ap.add_argument('--width', type=int, default=420, help='panel width in px')
args = ap.parse_args()

labels = args.labels.split(',')
try:
    font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 22)
    small = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 18)
except OSError:
    font = small = ImageFont.load_default()

panels = []
for p in args.panels:
    im = Image.open(p).convert('RGB')
    scale = args.width / im.width
    im = im.resize((args.width, max(1, round(im.height * scale))), Image.LANCZOS)
    if im.height > args.max_height:
        im = im.crop((0, 0, args.width, args.max_height))
    panels.append(im)

pad, head = 24, 44
top = head + (40 if args.title else 0)
H = max(p.height for p in panels) + top + pad
W = pad + len(panels) * (args.width + pad)
board = Image.new('RGB', (W, H), (38, 40, 46))
d = ImageDraw.Draw(board)
if args.title:
    d.text((pad, 14), args.title, fill=(235, 235, 240), font=font)
for i, im in enumerate(panels):
    x = pad + i * (args.width + pad)
    d.text((x, top - 34), labels[i] if i < len(labels) else '', fill=(170, 175, 190), font=small)
    board.paste(im, (x, top))
board.save(args.out, optimize=True)
print(args.out, board.size)
