#!/usr/bin/env python3
"""Render assets/screenshot.png: a clean mock of the voice UI (no real data).

Run with a Python that has Pillow:
    python scripts/make-screenshot.py
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "assets" / "screenshot.png"

MONO = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
MONO_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"

BG = "#101014"
WINDOW = "#17171c"
PANEL = "#1d1d24"
BORDER = "#2c2c36"
TEXT = "#d8d8e0"
DIM = "#7c7c88"
ACCENT = "#e5484d"
GREEN = "#30a46c"
YELLOW = "#e2b53e"

W, H = 1200, 520


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(MONO_BOLD if bold else MONO, size)


def main() -> None:
    image = Image.new("RGB", (W, H), BG)
    draw = ImageDraw.Draw(image)

    # window frame
    draw.rounded_rectangle((24, 24, W - 24, H - 24), radius=12, fill=WINDOW, outline=BORDER)
    # title bar dots
    for x, color in ((48, "#ff5f56"), (68, "#ffbd2e"), (88, "#27c93f")):
        draw.ellipse((x, 42, x + 12, 54), fill=color)

    # big dim logo
    logo = font(64, bold=True)
    logo_text = "opencode"
    box = draw.textbbox((0, 0), logo_text, font=logo)
    draw.text(
        ((W - (box[2] - box[0])) / 2, 120),
        logo_text,
        font=logo,
        fill="#2b2b34",
    )

    # prompt box
    prompt = (180, 230, W - 180, 320)
    draw.rounded_rectangle(prompt, radius=10, fill=PANEL, outline=BORDER)
    draw.text((200, 250), "Ask anything…", font=font(20), fill=DIM)
    draw.text((
        200,
        282,
    ), "Build · Toolcall Fast (free)", font=font(16), fill=DIM)
    draw.rounded_rectangle((W - 240, 276, W - 210, 306), radius=6, fill="#33333d")
    draw.text((W - 233, 282), "↑", font=font(18, bold=True), fill=TEXT)

    # footer row: robot state + hints
    footer_y = 336
    draw.text((200, footer_y), "~/Desktop", font=font(17), fill=DIM)
    draw.text((420, footer_y), "[◉o◉]", font=font(17, bold=True), fill=ACCENT)
    draw.text((492, footer_y), "listening… 3s", font=font(17), fill=ACCENT)
    draw.text((760, footer_y), "shift+tab agents", font=font(17), fill=DIM)
    draw.text((980, footer_y), "ctrl+p commands", font=font(17), fill=DIM)

    # confirm dialog
    dialog = (300, 370, 900, 470)
    draw.rounded_rectangle(dialog, radius=10, fill=PANEL, outline=BORDER)
    draw.text((330, 388), "Send voice input?", font=font(20, bold=True), fill=TEXT)
    draw.text((330, 418), '"Hello, can you hear my voice?"', font=font(17), fill=DIM)
    draw.text((740, 440), "Discard", font=font(16), fill=DIM)
    draw.rounded_rectangle((820, 434, 872, 458), radius=5, fill="#33333d")
    draw.text((830, 437), "Send", font=font(16, bold=True), fill=TEXT)

    # toast (top right)
    toast = (880, 42, W - 56, 120)
    draw.rounded_rectangle(toast, radius=8, fill=PANEL, outline=BORDER)
    draw.ellipse((898, 60, 910, 72), outline=GREEN, width=2)
    draw.text((920, 56), "Voice", font=font(16, bold=True), fill=TEXT)
    draw.text((898, 86), "Hello, can you hear my voice?", font=font(15), fill=DIM)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    image.save(OUT)
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
