#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统计书库里有多少本书带合法 ISBN。

只读：只打开文件读元数据，不改不删不移动任何东西。
只用 Python3 标准库，不需要 pip 装任何东西。

用法：
    python3 isbn-stats.py /vol1/1000/EBook
    python3 isbn-stats.py /vol1/1000/EBook --out /tmp/isbn.csv

判定规则：
  1) 内嵌元数据里抽 ISBN（EPUB 的 dc:identifier、MOBI/AZW3 的 EXTH type 104）
  2) 文件名里抽 ISBN（很多下载来的书文件名就带号）
  3) 两种都过 ISBN-10/13 校验位，并把 ISBN-10 归一到 ISBN-13

为什么要校验位：大量中文电子书的 dc:identifier 里塞的是 UUID 或者
calibre 自己的编号，见到 identifier 就当 ISBN 会让统计彻底失真。
"""

import csv
import os
import re
import struct
import sys
import zipfile

DEFAULT_ROOT = '/vol1/1000/EBook'
PARSE_EXTS = {'.epub', '.mobi', '.azw3', '.azw'}
ALL_EXTS = {'.epub', '.mobi', '.azw3', '.azw', '.pdf', '.txt', '.doc', '.docx', '.chm', '.djvu'}

# 13 位：978/979 开头，中间允许连字符/空格
CAND13 = re.compile(r'(?<!\d)97[89](?:[-\u2010-\u2015 ]?\d){10}(?!\d)')
# 10 位：末位可能是 X
CAND10 = re.compile(r'(?<!\d)\d(?:[-\u2010-\u2015 ]?\d){8}[-\u2010-\u2015 ]?[\dXx](?!\d)')
TAG_IDENT = re.compile(r'<(?:dc:)?identifier[^>]*>([\s\S]*?)</(?:dc:)?identifier>', re.I)
ENTITIES = {'&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'"}


def unescape(s):
    for k, v in ENTITIES.items():
        s = s.replace(k, v)
    return s


def isbn13_ok(s):
    if len(s) != 13 or not s.isdigit():
        return False
    total = sum((1 if i % 2 == 0 else 3) * int(c) for i, c in enumerate(s))
    return total % 10 == 0


def isbn10_ok(s):
    if len(s) != 10:
        return False
    total = 0
    for i, c in enumerate(s):
        if c in 'Xx':
            if i != 9:
                return False
            v = 10
        elif c.isdigit():
            v = int(c)
        else:
            return False
        total += v * (10 - i)
    return total % 11 == 0


def to13(s):
    """ISBN-10 归一到 ISBN-13：前缀 978 + 前 9 位 + 重算校验位。"""
    if len(s) == 13:
        return s
    body = '978' + s[:9]
    total = sum((1 if i % 2 == 0 else 3) * int(c) for i, c in enumerate(body))
    return body + str((10 - total % 10) % 10)


def pick_isbn(text):
    """从任意字符串里抽第一个合法 ISBN，返回 ISBN-13 或空串。"""
    if not text:
        return ''
    for rx in (CAND13, CAND10):
        for m in rx.finditer(text):
            raw = re.sub(r'[^0-9Xx]', '', m.group(0))
            if len(raw) == 13 and isbn13_ok(raw):
                return raw
            if len(raw) == 10 and isbn10_ok(raw):
                return to13(raw)
    return ''


def epub_identifiers(path):
    """返回 (identifier 原文列表, 是否成功打开)。"""
    ids = []
    try:
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
            opfs = []
            if 'META-INF/container.xml' in names:
                try:
                    root = z.read('META-INF/container.xml').decode('utf-8', 'replace')
                    for m in re.finditer(r'full-path\s*=\s*"([^"]+)"', root):
                        opfs.append(m.group(1))
                except Exception:
                    pass
            if not opfs:
                # 不规范的 epub：直接在包里翻 opf
                opfs = [n for n in names if n.lower().endswith('.opf')][:3]
            for p in opfs[:3]:
                try:
                    xml = z.read(p).decode('utf-8', 'replace')
                except Exception:
                    continue
                for m in TAG_IDENT.finditer(xml):
                    v = unescape(m.group(1)).strip()
                    if v:
                        ids.append(v)
    except (zipfile.BadZipFile, OSError, RuntimeError):
        return [], False
    return ids, True


def _read_exth(buf, at):
    """读 EXTH 记录表，返回 [(type, bytes)]。"""
    if at + 12 > len(buf):
        return []
    header_len = struct.unpack('>I', buf[at + 4:at + 8])[0]
    count = struct.unpack('>I', buf[at + 8:at + 12])[0]
    if header_len < 12 or count > 4096:
        return []
    out = []
    p = at + 12
    end = min(at + header_len, len(buf))
    while p + 8 <= end and len(out) < count:
        rtype, rlen = struct.unpack('>II', buf[p:p + 8])
        if rlen < 8 or p + rlen > end:
            break
        out.append((rtype, buf[p + 8:p + rlen]))
        p += rlen
    return out


def _mobi_blocks(buf):
    """定位 MOBI header 与 EXTH，返回 EXTH 记录表。"""
    hits = []
    # MOBI header 固定在记录 0 的偏移 16 处（前面是 16 字节 PalmDOC 头）
    if len(buf) > 24 and buf[16:20] == b'MOBI':
        mlen = struct.unpack('>I', buf[20:24])[0]
        if 0 < mlen < 4096:
            base = 16 + mlen
            # 有的书在 MOBI header 之后补了 4 字节对齐
            for at in (base, base + 4):
                if buf[at:at + 4] == b'EXTH':
                    hits.append(_read_exth(buf, at))
                    break
    # AZW3 常见双段结构（原始 MOBI + KF8），第二段要单独找
    if not hits:
        start = 0
        while True:
            at = buf.find(b'EXTH', start, 1024 * 512)
            if at < 0:
                break
            recs = _read_exth(buf, at)
            if recs:
                hits.append(recs)
                break
            start = at + 4
    return hits


def mobi_identifiers(path):
    """返回 (identifier 原文列表, 是否成功打开)。"""
    try:
        with open(path, 'rb') as f:
            buf = f.read(1024 * 512)
    except OSError:
        return [], False
    if len(buf) < 132:
        return [], False
    ids = []
    for recs in _mobi_blocks(buf):
        for rtype, val in recs:
            if rtype == 104:  # ISBN
                try:
                    s = val.decode('utf-8', 'replace').strip()
                except Exception:
                    continue
                if s:
                    ids.append(s)
    return ids, True


def scan(root):
    rows = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.startswith('.')]
        for name in filenames:
            ext = os.path.splitext(name)[1].lower()
            if ext not in ALL_EXTS:
                continue
            full = os.path.join(dirpath, name)
            row = {
                'path': full,
                'fmt': ext.lstrip('.'),
                'parsed': False,
                'meta_isbn': '',
                'name_isbn': '',
                'ids': 0,
            }
            row['name_isbn'] = pick_isbn(os.path.splitext(name)[0])
            if ext in PARSE_EXTS:
                if ext == '.epub':
                    ids, ok = epub_identifiers(full)
                else:
                    ids, ok = mobi_identifiers(full)
                row['parsed'] = ok
                row['ids'] = len(ids)
                for v in ids:
                    got = pick_isbn(v)
                    if got:
                        row['meta_isbn'] = got
                        break
            rows.append(row)
            if len(rows) % 200 == 0:
                sys.stderr.write('\r已扫 %d 本…' % len(rows))
                sys.stderr.flush()
    if rows:
        sys.stderr.write('\r已扫 %d 本，完成。\n' % len(rows))
    return rows


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    root = args[0] if args else DEFAULT_ROOT
    out = ''
    if '--out' in sys.argv:
        i = sys.argv.index('--out')
        if i + 1 < len(sys.argv):
            out = sys.argv[i + 1]

    if not os.path.isdir(root):
        sys.stderr.write('目录不存在：%s\n' % root)
        return 2

    rows = scan(root)
    total = len(rows)
    if not total:
        sys.stderr.write('这个目录下没找到书。是不是路径不对？\n')
        return 1

    by_fmt = {}
    for r in rows:
        by_fmt.setdefault(r['fmt'], []).append(r)

    parseable = [r for r in rows if r['fmt'] in {e.lstrip('.') for e in PARSE_EXTS}]
    has_meta = [r for r in rows if r['meta_isbn']]
    has_name = [r for r in rows if r['name_isbn']]
    has_any = [r for r in rows if r['meta_isbn'] or r['name_isbn']]
    bad_id = [r for r in parseable if r['ids'] > 0 and not r['meta_isbn']]
    no_id = [r for r in parseable if r['ids'] == 0 and r['parsed']]
    unparsed = [r for r in parseable if not r['parsed']]

    line = '=' * 58
    print(line)
    print('书库：%s' % root)
    print(line)
    print('文件总数            %6d' % total)
    print('')
    print('按格式：')
    for fmt in sorted(by_fmt, key=lambda f: -len(by_fmt[f])):
        print('  %-6s %6d' % (fmt, len(by_fmt[fmt])))
    print('')
    print('可解析格式（epub/mobi/azw3/azw） %d' % len(parseable))
    print('  文件打不开                       %d' % len(unparsed))
    print('  有标识符但校验位不合法           %d' % len(bad_id))
    print('  没有 ISBN 字段                   %d' % len(no_id))
    print('')
    print(line)
    print('内嵌元数据里带合法 ISBN            %6d  (%s)' % (
        len(has_meta), pct(len(has_meta), len(parseable))))
    print('文件名里带合法 ISBN                %6d  (%s)' % (
        len(has_name), pct(len(has_name), total)))
    print('两者至少一处有                     %6d  (%s)' % (
        len(has_any), pct(len(has_any), total)))
    print(line)
    print('')

    print('各格式内嵌 ISBN 覆盖率：')
    for fmt in sorted(by_fmt, key=lambda f: -len(by_fmt[f])):
        group = by_fmt[fmt]
        hit = sum(1 for r in group if r['meta_isbn'])
        print('  %-6s %5d / %-5d %s' % (fmt, hit, len(group), pct(hit, len(group))))
    print('')

    samples = [r for r in rows if r['meta_isbn']][:8]
    if samples:
        print('内嵌 ISBN 抽样：')
        for r in samples:
            print('  %s  %s' % (r['meta_isbn'], os.path.basename(r['path'])[:52]))
        print('')

    name_samples = [r for r in rows if r['name_isbn'] and not r['meta_isbn']][:8]
    if name_samples:
        print('只有文件名带 ISBN 的抽样：')
        for r in name_samples:
            print('  %s  %s' % (r['name_isbn'], os.path.basename(r['path'])[:52]))
        print('')

    if out:
        try:
            with open(out, 'w', encoding='utf-8-sig', newline='') as f:
                w = csv.writer(f)
                w.writerow(['path', 'format', 'parsed', 'identifiers', 'meta_isbn', 'name_isbn'])
                for r in rows:
                    w.writerow([r['path'], r['fmt'], int(r['parsed']), r['ids'],
                                r['meta_isbn'], r['name_isbn']])
            print('明细已写入：%s' % out)
        except OSError as e:
            print('明细写入失败：%s' % e)

    m = rate(len(has_meta), len(parseable))
    print('')
    print('结论参考：')
    if m >= 0.30:
        print('  内嵌覆盖率 %.1f%%，够高，值得让 ISBN 参与作品合并。' % (m * 100))
    elif m >= 0.10:
        print('  内嵌覆盖率 %.1f%%，偏低。建议只当展示字段，合并仍以标题+作者为准。' % (m * 100))
    else:
        print('  内嵌覆盖率 %.1f%%，太低。ISBN 只能当展示字段，绝不要动合并逻辑。' % (m * 100))
    return 0


def rate(a, b):
    return (a / b) if b else 0.0


def pct(a, b):
    return '%.1f%%' % (rate(a, b) * 100)


if __name__ == '__main__':
    sys.exit(main())
