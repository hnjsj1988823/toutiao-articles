#!/usr/bin/env python3
"""
把本地图片以 base64 data URI 注入 HTML 模板的占位符，生成自包含预览页。

用法:
    python embed_image.py --html 预览页.html --image 配图.jpg
    python embed_image.py --html 预览页.html --image 配图.png --placeholder __IMG__ --max-side 1000
"""

import argparse
import base64
import io
import sys
from pathlib import Path


def guess_mime(path: Path) -> str:
    return {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".gif": "image/gif",
    }.get(path.suffix.lower(), "image/jpeg")


def main() -> None:
    ap = argparse.ArgumentParser(description="将图片以 base64 注入 HTML 占位符")
    ap.add_argument("--html", required=True, help="目标 HTML 文件")
    ap.add_argument("--image", required=True, help="要内嵌的图片文件")
    ap.add_argument("--placeholder", default="__IMG__", help="占位符（默认 __IMG__）")
    ap.add_argument("--max-side", type=int, default=1200, help="长边上限像素，超出则压缩（默认 1200）")
    args = ap.parse_args()

    html_path = Path(args.html)
    img_path = Path(args.image)
    if not html_path.exists():
        sys.exit(f"错误：HTML 不存在 -> {html_path}")
    if not img_path.exists():
        sys.exit(f"错误：图片不存在 -> {img_path}")

    data_bytes = img_path.read_bytes()
    mime = guess_mime(img_path)

    # 可选压缩，控制预览页体积
    try:
        from PIL import Image  # type: ignore

        im = Image.open(io.BytesIO(data_bytes))
        if max(im.size) > args.max_side:
            im = im.convert("RGB")
            ratio = args.max_side / max(im.size)
            new_size = (max(1, int(im.width * ratio)), max(1, int(im.height * ratio)))
            im = im.resize(new_size, Image.LANCZOS)  # type: ignore
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=86, optimize=True)
            data_bytes = buf.getvalue()
            mime = "image/jpeg"
            print(f"已压缩图片到 {new_size}")
    except ImportError:
        print("未检测到 Pillow，跳过压缩，直接内嵌原图")
    except Exception as exc:  # noqa: BLE001
        print(f"压缩失败（{exc}），使用原图")

    b64 = base64.b64encode(data_bytes).decode("ascii")
    data_uri = f"data:{mime};base64,{b64}"

    html = html_path.read_text(encoding="utf-8")
    count = html.count(args.placeholder)
    if count == 0:
        print(f"警告：HTML 中未找到占位符 {args.placeholder}，未做替换")
    else:
        html = html.replace(args.placeholder, data_uri)
        html_path.write_text(html, encoding="utf-8")

    print(f"完成：替换 {count} 处占位符，写入 base64 {len(b64)} 字符，输出 -> {html_path}")


if __name__ == "__main__":
    main()
