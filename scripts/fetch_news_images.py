#!/usr/bin/env python3
"""
从新闻页面提取候选图片链接（含 data-src / data-original 懒加载图），可选下载到本地。

用法:
    python fetch_news_images.py --url https://example.com/news.html
    python fetch_news_images.py --url https://example.com/news.html --download ./imgs
    python fetch_news_images.py --file page.html
"""

import argparse
import re
import sys
from pathlib import Path
from urllib.parse import urljoin
from urllib.request import Request, urlopen

ABS_IMG = re.compile(r"https?://[^\"'\s<>]+?\.(?:jpg|jpeg|png|webp)(?:\?[^\"'\s<>]*)?", re.I)
IMG_TAG = re.compile(r"<img[^>]+>", re.I)
ATTR = re.compile(r"(?:data-src|data-original|data-lazy-src|src)\s*=\s*[\"']([^\"']+)[\"']", re.I)
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"


def load_html(url: str | None, file: str | None) -> tuple[str, str]:
    """返回 (html, base_url)。"""
    if url:
        req = Request(url, headers={"User-Agent": UA})
        with urlopen(req, timeout=30) as resp:  # noqa: S310
            raw = resp.read()
            charset = resp.headers.get_content_charset() or "utf-8"
        return raw.decode(charset, errors="ignore"), url
    p = Path(file)  # type: ignore[arg-type]
    return p.read_text(encoding="utf-8", errors="ignore"), ""


def extract(html: str, base_url: str) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for m in ABS_IMG.findall(html):
        if m not in seen:
            seen.add(m)
            out.append(m)
    for tag in IMG_TAG.findall(html):
        for attr in ATTR.findall(tag):
            if attr.startswith("data:"):
                continue
            u = urljoin(base_url, attr) if base_url else attr
            if not u.lower().startswith(("http://", "https://")):
                continue
            if u not in seen:
                seen.add(u)
                out.append(u)
    return out


def download(urls: list[str], outdir: Path) -> None:
    outdir.mkdir(parents=True, exist_ok=True)
    for i, u in enumerate(urls, 1):
        try:
            req = Request(u, headers={"User-Agent": UA})
            with urlopen(req, timeout=30) as resp:  # noqa: S310
                data = resp.read()
            ext = Path(u.split("?")[0]).suffix.lower() or ".jpg"
            if ext not in (".jpg", ".jpeg", ".png", ".webp", ".gif"):
                ext = ".jpg"
            dest = outdir / f"img_{i:02d}{ext}"
            dest.write_bytes(data)
            print(f"  下载 {dest.name}  ({len(data)} bytes)  <- {u}")
        except Exception as exc:  # noqa: BLE001
            print(f"  跳过 {u}  ({exc})")


def main() -> None:
    ap = argparse.ArgumentParser(description="提取新闻页图片链接")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--url", help="新闻页 URL")
    g.add_argument("--file", help="本地 HTML 文件")
    ap.add_argument("--download", metavar="DIR", help="下载图片到指定目录")
    ap.add_argument("--limit", type=int, default=40, help="最多列出/下载多少张（默认 40）")
    args = ap.parse_args()

    html, base_url = load_html(args.url, args.file)
    urls = extract(html, base_url)[: args.limit]

    if not urls:
        print("未提取到图片链接。可能是图片由 JS 动态渲染，请改用浏览器打开页面查看。")
        return

    print(f"提取到 {len(urls)} 个候选图片链接：")
    for u in urls:
        print("  " + u)

    if args.download:
        print(f"\n开始下载到 {args.download} ...")
        download(urls, Path(args.download))
        print("下载完成。请用 ViewImage 逐张确认内容是否为相关现场图。")


if __name__ == "__main__":
    main()
