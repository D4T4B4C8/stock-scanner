"""
Barcode sheet generator
-----------------------
Creates Code128 barcodes, 10 rows per sheet. Each label is as wide as its
barcode needs, so as many as fit are placed on one row (never cut off).
on A4-sized images (2480 x 3508 px, 300 DPI).
Label size is calculated automatically so the grid fills the page.

Modes:
  1) Series          -> starting ID to ending ID
  2) Random          -> you type how many, then the numbers themselves
  3) Random + Series -> your random numbers first, then the series, line by line

Random input format:
  Separate IDs with spaces. To repeat an ID, write  ID,COUNT
  Example:  1 4,5 6 8   ->  1, 4, 4, 4, 4, 4, 6, 8

Install requirements:
    pip install python-barcode pillow
"""

import os
import re
import subprocess
import sys

import barcode
from barcode.codex import Code128
from PIL import Image, ImageDraw, ImageFont

# ---------------- SETTINGS ----------------
A4_W, A4_H = 2480, 3508          # A4 at 300 DPI
ROWS = 10                        # rows per sheet
PAGE_MARGIN = 40                 # px kept free around the page (printer-safe)
OUTPUT_DIR = "barcode_sheets"
DRAW_BORDER = True               # thin cut-line around each label
MODULE_W = 5                     # px per thin bar (fixed -> every barcode scans well)
MIN_LABEL_W = 480                # short numbers keep the normal label width
# ------------------------------------------

# label size is calculated so the grid fills the page
USABLE_W = A4_W - 2 * PAGE_MARGIN           # 2400 px of printable width
BC_H = (A4_H - 2 * PAGE_MARGIN) // ROWS     # 342 px
MARGIN_X = PAGE_MARGIN
MARGIN_Y = (A4_H - ROWS * BC_H) // 2

S = BC_H / 452                   # scale factor vs. the old layout
FONT_SIZE = int(56 * S)


def load_font(size):
    for name in ("DejaVuSans-Bold.ttf", "arialbd.ttf", "Arial Bold.ttf", "Arial.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


FONT = load_font(FONT_SIZE)


class FixedCode128(Code128):
    """python-barcode drops a leading '99' digit pair (it mistakes it for a
    'switch to Code C' symbol), so IDs like 998 or 992 scan wrongly.
    This keeps the data pair."""

    def _try_to_optimize(self, encoded):
        if encoded[1] == 99:          # data pair "99", not a charset switch
            return encoded
        return super()._try_to_optimize(encoded)


def make_barcode(value):
    """Return a BC_H-high image, as wide as needed, with Code128 barcode + number."""
    modules = FixedCode128(str(value)).build()[0]  # string of 0/1
    quiet = 10                                               # quiet-zone modules
    total_modules = len(modules) + 2 * quiet
    module_w = MODULE_W
    bc_w = max(MIN_LABEL_W, total_modules * module_w + int(20 * S))
    if bc_w > USABLE_W:                      # extremely long ID: shrink bars to fit page
        module_w = max(1, (USABLE_W - int(20 * S)) // total_modules)
        bc_w = USABLE_W
    bars_w = module_w * len(modules)

    img = Image.new("RGB", (bc_w, BC_H), "white")
    d = ImageDraw.Draw(img)

    x0 = (bc_w - bars_w) // 2
    top, bottom = int(50 * S), BC_H - int(120 * S)
    for i, bit in enumerate(modules):
        if bit == "1":
            d.rectangle([x0 + i * module_w, top,
                         x0 + (i + 1) * module_w - 1, bottom], fill="black")

    text = str(value)
    tw = d.textlength(text, font=FONT)
    d.text(((bc_w - tw) / 2, bottom + int(25 * S)), text, fill="black", font=FONT)

    if DRAW_BORDER:
        d.rectangle([0, 0, bc_w - 1, BC_H - 1], outline=(180, 180, 180), width=2)
    return img


# ---------------- INPUT HELPERS ----------------
def get_int(prompt, minimum=None):
    while True:
        try:
            n = int(input(prompt).strip())
        except ValueError:
            print("Please enter a whole number.")
            continue
        if minimum is not None and n < minimum:
            print(f"Please enter a number >= {minimum}.")
            continue
        return n


def get_series():
    """Ask for start and end, return list of IDs."""
    while True:
        start = get_int("Enter starting ID: ")
        end = get_int("Enter ending ID: ")
        if end < start:
            print("Ending ID must be >= starting ID. Try again.")
            continue
        return list(range(start, end + 1))


def parse_random(raw):
    """
    Turn input like '1 4,5 6 8' into (entries, ids).
    'ID,COUNT' repeats that ID COUNT times.
    Returns None and prints a message if the input is invalid.
    """
    # allow spaces around the comma: '4 , 5' -> '4,5'
    raw = re.sub(r"\s*,\s*", ",", raw.strip())
    tokens = raw.split()
    ids = []
    for tok in tokens:
        if "," in tok:
            parts = tok.split(",")
            if len(parts) != 2 or not parts[0].isdigit() or not parts[1].isdigit():
                print(f"'{tok}' is not valid. Use ID,COUNT like 4,5.")
                return None
            value, times = parts[0], int(parts[1])
            if times < 1:
                print(f"Count in '{tok}' must be at least 1.")
                return None
            ids.extend([value] * times)
        else:
            if not tok.isdigit():
                print(f"'{tok}' is not a whole number.")
                return None
            ids.append(tok)          # keep as string so leading zeros are preserved
    return len(tokens), ids


def get_random():
    """Ask how many IDs, then ask for them (ID,COUNT repeats an ID)."""
    count = get_int("How many random IDs? ", minimum=1)
    while True:
        raw = input(f"Enter {count} random ID(s), space separated "
                    f"(use ID,COUNT to repeat, e.g. 4,5): ")
        result = parse_random(raw)
        if result is None:
            print("Try again.")
            continue
        entries, ids = result
        if entries != count:
            print(f"You entered {entries} ID(s), but need exactly {count}. Try again.")
            continue
        if len(ids) != entries:
            print(f"-> {len(ids)} barcodes in total (repeats included).")
        return ids


def choose_mode():
    print("\nChoose mode:")
    print("  1) Series            (starting ID to ending ID)")
    print("  2) Random            (you type the numbers)")
    print("  3) Random + Series   (random numbers first, then series)")
    while True:
        choice = input("Enter 1, 2 or 3: ").strip()
        if choice in ("1", "2", "3"):
            return choice
        print("Please enter 1, 2 or 3.")


# ---------------- OUTPUT ----------------
def build_sheets(ids):
    """Flow labels left to right; wrap to next row when full, next sheet after ROWS rows."""
    total = len(ids)
    print(f"\nGenerating {total} barcodes...")
    os.makedirs(OUTPUT_DIR, exist_ok=True)

    # 1) split into sheets/rows based on each label's real width
    sheets, rows, row, row_w = [], [], [], 0
    for value in ids:
        img = make_barcode(value)
        if row and row_w + img.width > USABLE_W:
            rows.append(row)
            row, row_w = [], 0
            if len(rows) == ROWS:
                sheets.append(rows)
                rows = []
        row.append((value, img))
        row_w += img.width
    if row:
        rows.append(row)
    if rows:
        sheets.append(rows)

    # 2) draw each sheet
    paths = []
    for n, rows in enumerate(sheets, 1):
        sheet = Image.new("RGB", (A4_W, A4_H), "white")
        first = rows[0][0][0]
        last = rows[-1][-1][0]
        for r, row in enumerate(rows):
            x = MARGIN_X
            for value, img in row:
                sheet.paste(img, (x, MARGIN_Y + r * BC_H))
                x += img.width
        path = os.path.join(OUTPUT_DIR, f"sheet_{n}_{first}-{last}.png")
        sheet.save(path, dpi=(300, 300))
        count = sum(len(r) for r in rows)
        print(f"Saved {path}  ({count} barcodes, {len(rows)} rows)")
        paths.append(path)

    print("Done.")
    return paths


# ---------------- PRINTING ----------------
PRINT_CMD = ["lp", "-o", "fit-to-page", "-o", "position=center", "-o", "media=A4"]


def ask_yes_no(prompt):
    while True:
        ans = input(prompt).strip().lower()
        if ans in ("y", "yes"):
            return True
        if ans in ("n", "no"):
            return False
        print("Please enter y or n.")


def print_sheets(paths):
    if not ask_yes_no(f"\nPrint {len(paths)} sheet(s) now? (y/n): "):
        print("Not printing. Sheets are saved in", OUTPUT_DIR)
        return
    for path in paths:
        try:
            result = subprocess.run(PRINT_CMD + [path], capture_output=True, text=True)
        except FileNotFoundError:
            print("The 'lp' command was not found. Is CUPS installed?")
            return
        if result.returncode == 0:
            print("Sent to printer:", path, "-", result.stdout.strip())
        else:
            print("Printing failed for", path, "-", result.stderr.strip())


def main():
    mode = choose_mode()

    if mode == "1":
        ids = get_series()
    elif mode == "2":
        ids = get_random()
    else:
        series = get_series()
        randoms = get_random()
        ids = randoms + series        # random first, then series, one after another

    if not ids:
        print("Nothing to generate.")
        sys.exit(1)

    paths = build_sheets(ids)
    print_sheets(paths)


if __name__ == "__main__":
    main()
