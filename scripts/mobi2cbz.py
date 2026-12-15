#!/usr/bin/env python3
"""把 .mobi 转成 .cbz（smanga 不支持 mobi）

用法:
  mobi2cbz.py <mobi路径或目录> [--keep]
  不带 --keep 时删除原 mobi
"""
import os
import shutil
import sys
import tempfile
import zipfile

IMG = (".jpg", ".jpeg", ".png", ".webp", ".gif")
# 按优先级找图片目录
PREFER = ("HDImages", "hdimages", "Images", "images", "OEBPS/Images", "OEBPS/images")


def natkey(s):
    import re
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


def find_images(root):
    """返回 (目录, [文件名...]) —— 优先高清目录"""
    best = None
    for r, dirs, fs in os.walk(root):
        imgs = [f for f in fs if f.lower().endswith(IMG)]
        if not imgs:
            continue
        base = os.path.basename(r)
        score = 0
        for i, p in enumerate(PREFER):
            if base == p.split("/")[-1]:
                score = len(PREFER) - i
                break
        # 大图更多分
        score = score * 1000 + len(imgs)
        if best is None or score > best[0]:
            best = (score, r, sorted(imgs, key=natkey))
    return (best[1], best[2]) if best else (None, [])


def convert(mobi_path, keep=False):
    import mobi as mobi_lib
    base = os.path.splitext(mobi_path)[0]
    cbz_path = base + ".cbz"
    if os.path.exists(cbz_path):
        print("已存在 %s，跳过" % os.path.basename(cbz_path))
        return True
    td = None
    try:
        td, _ = mobi_lib.extract(mobi_path)
        img_dir, imgs = find_images(td)
        if not imgs:
            print("FAIL 无图片: %s" % os.path.basename(mobi_path))
            return False
        with zipfile.ZipFile(cbz_path, "w", zipfile.ZIP_STORED) as z:
            for i, f in enumerate(imgs, 1):
                ext = os.path.splitext(f)[1].lower()
                z.write(os.path.join(img_dir, f), "%04d%s" % (i, ext))
        print("OK %s -> %d 张 (%.1fMB)" % (
            os.path.basename(mobi_path), len(imgs), os.path.getsize(cbz_path) / 1048576))
        if not keep:
            os.remove(mobi_path)
        return True
    except Exception as e:
        print("FAIL %s: %s" % (os.path.basename(mobi_path), type(e).__name__))
        return False
    finally:
        if td and os.path.isdir(td):
            shutil.rmtree(td, ignore_errors=True)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    keep = "--keep" in sys.argv
    if not args:
        print("用法: mobi2cbz.py <mobi路径或目录> [--keep]")
        return
    target = args[0]
    files = []
    if os.path.isdir(target):
        for r, _, fs in os.walk(target):
            for f in fs:
                if f.lower().endswith(".mobi"):
                    files.append(os.path.join(r, f))
    elif target.lower().endswith(".mobi"):
        files = [target]
    print("待转换 %d 个 mobi" % len(files))
    ok = 0
    for f in files:
        if convert(f, keep):
            ok += 1
    print("完成 %d / %d" % (ok, len(files)))


if __name__ == "__main__":
    main()
