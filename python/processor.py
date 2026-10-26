
import base64
import io
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image, ImageDraw, ImageFont, ImageOps, ImageFilter

HOST = "127.0.0.1"
PORT = 8765

MAX_INPUT = 10 * 1024 * 1024
MAX_TEXT = 300
SIZE = 512
AUTHOR = "@dika.kita.bot"

# Font normal, bukan bold, untuk gaya brat seperti referensi.
FONT_NORMAL = [
    "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]

FONT_BOLD = [
    "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]


def load_font(size, bold=False):
    paths = FONT_BOLD if bold else FONT_NORMAL

    for path in paths:
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            pass

    return ImageFont.load_default()


def add_author(image):
    """Tambahkan watermark author di bagian bawah stiker."""
    image = image.convert("RGBA")
    draw = ImageDraw.Draw(image)

    font = load_font(15)
    label = f"© {AUTHOR}"

    # Letakkan di pojok kanan bawah dengan warna abu-abu.
    box = draw.textbbox((0, 0), label, font=font)
    width = box[2] - box[0]
    height = box[3] - box[1]

    x = SIZE - width - 12
    y = SIZE - height - 9

    draw.text(
        (x, y - box[1]),
        label,
        font=font,
        fill=(100, 100, 100, 210),
    )

    return image


def wrap_text(draw, text, font, max_width):
    """Bungkus teks berdasarkan lebar pixel, bukan jumlah karakter."""
    words = text.split()
    lines = []
    line = ""

    for word in words:
        candidate = f"{line} {word}".strip()

        if draw.textbbox((0, 0), candidate, font=font)[2] <= max_width:
            line = candidate
            continue

        if line:
            lines.append(line)
            line = ""

        # Pecah kata panjang agar tidak melewati batas kanvas.
        part = ""
        for char in word:
            candidate = part + char

            if draw.textbbox((0, 0), candidate, font=font)[2] <= max_width:
                part = candidate
            else:
                if part:
                    lines.append(part)
                part = char

        line = part

    if line:
        lines.append(line)

    return lines

def text_sticker(text):
    text = text.strip()

    if not text:
        raise ValueError("Gunakan .brat diikuti teks.")

    if len(text) > MAX_TEXT:
        raise ValueError("Maksimum teks adalah 300 karakter.")

    image = Image.new("RGB", (SIZE, SIZE), "white")
    draw = ImageDraw.Draw(image)

    left = 12
    right = 12
    top = 10
    bottom = 10

    max_width = SIZE - left - right
    max_height = SIZE - top - bottom
    words = text.split()

    if not words:
        raise ValueError("Teks tidak boleh kosong.")

    # Tentukan font terbesar untuk setiap kata secara terpisah.
    word_data = []

    for word in words:
        chosen = None

        for font_size in range(180, 7, -1):
            font = load_font(font_size)
            box = draw.textbbox((0, 0), word, font=font)
            width = box[2] - box[0]
            height = box[3] - box[1]

            if width <= max_width and height <= max_height:
                chosen = {
                    "word": word,
                    "font": font,
                    "width": width,
                    "height": height,
                    "box": box,
                }
                break

        if chosen is None:
            raise ValueError(
                f"Kata '{word}' terlalu panjang untuk kanvas."
            )

        word_data.append(chosen)

    # Susun kata menjadi baris berdasarkan lebar aktualnya.
    lines = []
    current_line = []
    current_width = 0
    space_width = draw.textlength(" ", font=load_font(30))

    for item in word_data:
        item_space = (
            draw.textlength(" ", font=item["font"])
        )

        extra_width = (
            item["width"] + (item_space if current_line else 0)
        )

        if current_line and current_width + extra_width > max_width:
            lines.append(current_line)
            current_line = []
            current_width = 0
            extra_width = item["width"]

        current_line.append(item)
        current_width += extra_width

    if current_line:
        lines.append(current_line)

    # Atur jarak antarbaris berdasarkan tinggi kata tertinggi.
    line_heights = [
        max(item["height"] for item in line)
        for line in lines
    ]

    total_text_height = sum(line_heights)

    if len(lines) > 1:
        gap_y = min(
            12,
            max(0, (max_height - total_text_height) / (len(lines) - 1)),
        )
    else:
        gap_y = 0

    # Jika tinggi keseluruhan berlebih, perkecil semua font
    # secara proporsional dan hitung ulang tata letaknya.
    if total_text_height + gap_y * max(0, len(lines) - 1) > max_height:
        scale = max_height / (
            total_text_height + gap_y * max(0, len(lines) - 1)
        )
        for item in word_data:
            new_size = max(8, int(item["font"].size * scale))
            item["font"] = load_font(new_size)
            box = draw.textbbox((0, 0), item["word"], font=item["font"])
            item["box"] = box
            item["width"] = box[2] - box[0]
            item["height"] = box[3] - box[1]

        # Hitung ulang baris sesudah penyesuaian tinggi.
        return text_sticker_fitted(text, image, draw, left, right, top, bottom)

    y = top + max(
        0,
        (max_height - total_text_height - gap_y * (len(lines) - 1)) / 2,
    )

    for line_index, line in enumerate(lines):
        line_height = line_heights[line_index]

        widths = [item["width"] for item in line]
        natural_spaces = [
            draw.textlength(" ", font=item["font"])
            for item in line[:-1]
        ]

        occupied = sum(widths) + sum(natural_spaces)

        # Baris yang bukan baris terakhir diratakan kiri-kanan.
        if line_index < len(lines) - 1 and len(line) > 1:
            gap = (max_width - sum(widths)) / (len(line) - 1)
            x = left

            for item in line:
                box = item["box"]
                draw.text(
                    (round(x - box[0]), round(y - box[1])),
                    item["word"],
                    font=item["font"],
                    fill="black",
                )
                x += item["width"] + gap
        else:
            # Baris terakhir rata kiri.
            x = left

            for index, item in enumerate(line):
                box = item["box"]
                draw.text(
                    (round(x - box[0]), round(y - box[1])),
                    item["word"],
                    font=item["font"],
                    fill="black",
                )
                if index < len(line) - 1:
                    x += item["width"] + natural_spaces[index]

        y += line_height + gap_y

    image = image.resize((384, 384), Image.Resampling.LANCZOS)
    image = image.resize((SIZE, SIZE), Image.Resampling.BILINEAR)

    return image


def text_sticker_fitted(text, image, draw, left, right, top, bottom):
    """Tata ulang teks jika tinggi baris memerlukan penyesuaian."""
    max_width = SIZE - left - right
    max_height = SIZE - top - bottom
    words = text.split()

    for base_size in range(120, 7, -1):
        lines = []
        current = []
        current_width = 0

        for word in words:
            font = load_font(base_size)
            box = draw.textbbox((0, 0), word, font=font)
            width = box[2] - box[0]

            if width > max_width:
                # Font kata panjang disesuaikan secara mandiri.
                for size in range(base_size, 7, -1):
                    candidate = load_font(size)
                    cb = draw.textbbox((0, 0), word, font=candidate)
                    if cb[2] - cb[0] <= max_width:
                        font = candidate
                        box = cb
                        width = cb[2] - cb[0]
                        break

            item = {
                "word": word,
                "font": font,
                "box": box,
                "width": width,
                "height": box[3] - box[1],
            }

            space = draw.textlength(" ", font=font)

            if current and current_width + space + width > max_width:
                lines.append(current)
                current = []
                current_width = 0

            if current:
                current_width += space

            current.append(item)
            current_width += width

        if current:
            lines.append(current)

        heights = [max(item["height"] for item in line) for line in lines]
        gap_y = 4
        total_height = sum(heights) + gap_y * max(0, len(lines) - 1)

        if total_height <= max_height:
            y = top + (max_height - total_height) / 2

            for i, line in enumerate(lines):
                line_height = heights[i]
                widths = [item["width"] for item in line]

                if i < len(lines) - 1 and len(line) > 1:
                    gap = (max_width - sum(widths)) / (len(line) - 1)
                else:
                    gap = draw.textlength(" ", font=line[0]["font"])

                x = left

                for item in line:
                    box = item["box"]
                    draw.text(
                        (round(x - box[0]), round(y - box[1])),
                        item["word"],
                        font=item["font"],
                        fill="black",
                    )
                    x += item["width"] + gap

                y += line_height + gap_y

            result = image.resize((384, 384), Image.Resampling.LANCZOS)
            return result.resize((SIZE, SIZE), Image.Resampling.BILINEAR)

    raise ValueError("Teks terlalu panjang untuk kanvas.")


def image_sticker(raw, effect):
    if not raw or len(raw) > MAX_INPUT:
        raise ValueError("Gambar kosong atau melebihi 10 MB.")

    with Image.open(io.BytesIO(raw)) as source:
        if source.width * source.height > 20_000_000:
            raise ValueError("Resolusi gambar terlalu besar.")

        image = ImageOps.exif_transpose(source).convert("RGBA")

    image.thumbnail((SIZE, SIZE), Image.Resampling.LANCZOS)

    canvas = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    x = (SIZE - image.width) // 2
    y = (SIZE - image.height) // 2
    canvas.alpha_composite(image, (x, y))

    if effect == "hitam":
        alpha = canvas.getchannel("A")
        canvas = ImageOps.grayscale(canvas.convert("RGB")).convert("RGBA")
        canvas.putalpha(alpha)

    elif effect == "balik":
        canvas = ImageOps.mirror(canvas)

    elif effect == "bulat":
        mask = Image.new("L", (SIZE, SIZE), 0)
        draw = ImageDraw.Draw(mask)
        draw.rounded_rectangle(
            (0, 0, SIZE - 1, SIZE - 1),
            radius=90,
            fill=255,
        )

        alpha = canvas.getchannel("A")
        canvas.putalpha(
            Image.composite(
                alpha,
                Image.new("L", (SIZE, SIZE), 0),
                mask,
            )
        )

    elif effect != "normal":
        raise ValueError("Efek tidak dikenal.")

    return canvas


def to_webp(image):
    # Kompresi sedikit lebih agresif agar hasil tidak terlalu tajam.
    for quality in (55, 45, 35, 25):
        output = io.BytesIO()
        image.save(
            output,
            format="WEBP",
            quality=quality,
            method=4,
        )

        if output.tell() <= 100 * 1024:
            return output.getvalue()

    raise ValueError("Hasil terlalu besar untuk batas ukuran stiker.")


class Handler(BaseHTTPRequestHandler):
    def respond(self, status, payload):
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path != "/process":
            self.respond(404, {"error": "Endpoint tidak ditemukan"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))

            if length <= 0 or length > MAX_INPUT * 2:
                raise ValueError("Ukuran permintaan tidak valid.")

            request = json.loads(self.rfile.read(length))
            action = request.get("action", "")

            if action == "text":
                image = text_sticker(str(request.get("text", "")))

            elif action == "image":
                raw = base64.b64decode(
                    request.get("image", ""),
                    validate=True,
                )
                image = image_sticker(
                    raw,
                    request.get("effect", "normal"),
                )

            else:
                raise ValueError("Perintah tidak dikenal.")

            result = to_webp(image)

            self.respond(200, {
                "image": base64.b64encode(result).decode("ascii")
            })

        except Exception as error:
            self.respond(400, {"error": str(error)})

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    print(f"StikerBot Python aktif di {HOST}:{PORT}")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
