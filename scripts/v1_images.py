"""Draws the header pictures for the v1 email designs into v1/img/.

Run from the repository root on Windows (it uses the Segoe UI fonts):  python scripts/v1_images.py
Flat shapes and plain text only, so the pictures stay sharp and small. Each is drawn at 4x and
scaled down for smooth edges; the files are 1120 px wide, shown at 560 px in the email (2x for sharp phones).
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).resolve().parent.parent / 'v1' / 'img'
FONTS = Path('C:/Windows/Fonts')
W, SS = 1120, 4  # final width, supersampling factor

KIND = {
    'live': dict(tint='#E7F6EC', tint2='#CDEBD6', accent='#16A34A', deep='#15803D',
                 title='Live class', sub='Join on Zoom from this email', band='Live class on Zoom'),
    'recorded': dict(tint='#FEF3E2', tint2='#FADDB0', accent='#D97706', deep='#92400E',
                     title='Class recording', sub='Watch any time, on any device', band='Class recording'),
}


def font(name, size):
    return ImageFont.truetype(str(FONTS / name), size * SS)


class Canvas:
    """Coordinates are in final pixels; everything is scaled by SS internally."""

    def __init__(self, h, bg):
        self.h = h
        self.img = Image.new('RGB', (W * SS, h * SS), bg)
        self.d = ImageDraw.Draw(self.img)

    def s(self, *v):
        return [x * SS for x in v]

    def rect(self, box, fill=None, r=0, outline=None, width=0):
        self.d.rounded_rectangle(self.s(*box), r * SS, fill=fill, outline=outline, width=width * SS)

    def circle(self, cx, cy, r, fill=None, outline=None, width=0):
        self.d.ellipse(self.s(cx - r, cy - r, cx + r, cy + r), fill=fill, outline=outline, width=width * SS)

    def poly(self, pts, fill):
        self.d.polygon([(x * SS, y * SS) for x, y in pts], fill=fill)

    def text(self, xy, s, f, fill, spacing=0, anchor='la'):
        x, y = xy
        if not spacing:
            self.d.text((x * SS, y * SS), s, font=f, fill=fill, anchor=anchor)
            return
        for ch in s:  # letter-spaced: one character at a time
            self.d.text((x * SS, y * SS), ch, font=f, fill=fill, anchor=anchor)
            x += f.getlength(ch) / SS + spacing

    def save(self, name):
        OUT.mkdir(parents=True, exist_ok=True)
        out = self.img.resize((W, self.h), Image.LANCZOS).quantize(colors=96, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
        out.save(OUT / name, optimize=True)


def camera(c, cx, cy, size, color):
    """Video camera: a rounded body with a lens triangle on the right."""
    bw, bh = size * 1.0, size * 0.72
    c.rect((cx - bw * 0.62, cy - bh / 2, cx + bw * 0.22, cy + bh / 2), fill=color, r=size * 0.14)
    c.poly([(cx + bw * 0.26, cy), (cx + bw * 0.62, cy - bh * 0.42), (cx + bw * 0.62, cy + bh * 0.42)], fill=color)


def play(c, cx, cy, size, color):
    c.poly([(cx - size * 0.32, cy - size * 0.42), (cx - size * 0.32, cy + size * 0.42), (cx + size * 0.44, cy)], fill=color)


def clean(kind):
    """Clean card: an IELTS answer sheet (ruled lines, red margin) with the kind written on it, and the exam-hall
    clock set to class time. Live gets a green status dot; a recording gets an amber rewind arrow round the clock."""
    import math
    k = KIND[kind]
    ink, paper = '#0A1226', '#FBF9F4'
    c = Canvas(320, paper)
    line = lambda pts, fill, width: c.d.line([x * SS for p in pts for x in p], fill=fill, width=round(width * SS))
    for y in range(40, 320, 40):
        line([(0, y), (W, y)], '#E2E7F0', 2)
    line([(88, 0), (88, 320)], '#EEC6BF', 3)
    # Words sit on the ruled lines, like handwriting on the sheet.
    c.text((120, 72), 'Rimons IELTS', font('seguisb.ttf', 26), '#5B6478', anchor='ls')
    c.text((116, 192), k['title'], font('georgia.ttf', 84), ink, anchor='ls')
    c.circle(128, 263, 7, fill=k['accent'])
    c.text((146, 272), 'On Zoom' if kind == 'live' else 'Watch any time', font('segoeui.ttf', 30), '#3B4660', anchor='ls')
    # The clock: a soft paper shadow, the face, twelve ticks, hands at eight.
    cx, cy, r = 920, 160, 104
    c.circle(cx + 6, cy + 8, r, fill='#EEEAE1')
    c.circle(cx, cy, r, fill='#FFFFFF', outline=ink, width=6)
    for i in range(12):
        a = math.radians(i * 30)
        inner = 80 if i % 3 == 0 else 86
        line([(cx + inner * math.sin(a), cy - inner * math.cos(a)), (cx + 94 * math.sin(a), cy - 94 * math.cos(a))], ink, 5 if i % 3 == 0 else 3)
    hour = math.radians(240)
    line([(cx, cy), (cx + 52 * math.sin(hour), cy - 52 * math.cos(hour))], ink, 10)
    line([(cx, cy), (cx, cy - 76)], ink, 6)
    c.circle(cx, cy, 10, fill=ink)
    c.circle(cx, cy, 4, fill=k['accent'])
    if kind == 'recorded':
        R = 132
        c.d.arc([x * SS for x in (cx - R, cy - R, cx + R, cy + R)], start=165, end=375, fill=k['accent'], width=8 * SS)
        a = math.radians(165)
        px, py = cx + R * math.cos(a), cy + R * math.sin(a)
        tx, ty = math.sin(a), -math.cos(a)  # direction of travel going backwards round the clock
        nx, ny = math.cos(a), math.sin(a)
        c.poly([(px + 20 * tx, py + 20 * ty), (px - 8 * tx + 15 * nx, py - 8 * ty + 15 * ny), (px - 8 * tx - 15 * nx, py - 8 * ty - 15 * ny)], k['accent'])
    c.save(f'clean-{kind}.png')


def spotlight(kind):
    """Spotlight: dark poster top. A dot grid, rings around a bright icon, a coloured top edge."""
    k = KIND[kind]
    c = Canvas(400, '#111A2E')
    for x in range(40, W, 40):
        for y in range(30, 400, 40):
            c.circle(x, y, 2.2, fill='#1F2A45')
    for r, col in ((190, '#18233B'), (150, '#1C2944'), (112, '#22314F')):
        c.circle(560, 210, r, fill=col)
    c.circle(560, 210, 76, fill=k['accent'])
    (camera if kind == 'live' else play)(c, 560 if kind == 'live' else 566, 210, 64, '#FFFFFF')
    c.rect((0, 0, W, 10), fill=k['accent'])
    c.save(f'spotlight-{kind}.png')


def classic(kind):
    """Classic Rimons: navy band with fine diagonal stripes, the name large, a light-blue rule."""
    k = KIND[kind]
    c = Canvas(260, '#1A3B5D')
    for x in range(-260, W + 260, 28):
        c.poly([(x, 260), (x + 260, 0), (x + 270, 0), (x + 10, 260)], fill='#1E4268')
    c.text((64, 70), 'RIMONS IELTS', font('segoeuib.ttf', 60), '#FFFFFF', spacing=6)
    c.text((66, 154), k['band'], font('seguisb.ttf', 40), '#9DB8FF')
    c.circle(980, 126, 74, fill='#14304D', outline='#2A9DF4', width=6)
    (camera if kind == 'live' else play)(c, 980 if kind == 'live' else 986, 126, 64, '#FFFFFF')
    c.rect((0, 246, W, 260), fill='#2A9DF4')
    c.save(f'classic-{kind}.png')


if __name__ == '__main__':
    for kind in KIND:
        clean(kind); spotlight(kind); classic(kind)
    for p in sorted(OUT.glob('*.png')):
        print(p.relative_to(OUT), p.stat().st_size, 'B')
