"""Check local Markdown links and heading/HTML anchors in repository-visible documentation."""
import argparse
import html
from pathlib import Path
import re
import subprocess
import unicodedata
from urllib.parse import unquote, urlsplit


def unfenced(text):
    fence = None
    for line in text.splitlines():
        marker = re.match(r'^\s*(\x60{3,}|~{3,})',line)
        if marker and (fence is None or marker[1].startswith(fence)):
            fence = marker[1] if fence is None else None
            yield ''
        else:
            yield '' if fence else line


def headings(text):
    found, counts = set(), {}
    for line in unfenced(text):
        found.update(re.findall(r'<a\b[^>]*\b(?:name|id)=["\']([^"\']+)["\']',line,re.I))
        heading=re.match(r'^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$',line)
        if heading:
            name=html.unescape(re.sub(r'<[^>]*>','',heading[1])).lower()
            name=''.join(c if c!=' ' else '-' for c in name if c in ' -_' or unicodedata.category(c)[0] in 'LMN')
            number=counts.get(name,0)
            found.add(name if number==0 else name+'-'+str(number))
            counts[name]=number+1
    return found


def audit(root, paths, source_paths=None):
    checked=anchors=literals=0
    errors=[]
    known={}
    for path in paths:
        text=path.read_text()
        # Packaged instructions can explicitly reference the full checkout. Verify those
        # repository paths there, including shell snippets, against publishable files only.
        if source_paths is not None:
            for no,line in enumerate(text.splitlines(),1):
                for name in re.findall(r'(?<![\w/.-])(?:tools|docs|scripts|bridges|tests)/[\w./-]+\.(?:py|mjs|cjs|sh|swift|md)\b',line,re.ASCII):
                    literals+=1
                    if name not in source_paths:
                        errors.append((path.relative_to(root),no,'missing source path '+name))
        for no,line in enumerate(unfenced(text),1):
            # Escaped/image references use the same destination grammar.
            for m in re.finditer(r'\]\(\s*(?:<([^>]+)>|((?:[^()\s]+|\([^()\s]*\))+))(?:\s+["\'][^"\']*["\'])?\s*\)',line):
                href=html.unescape(m[1] or m[2])
                url=urlsplit(href)
                if url.scheme or url.netloc:
                    continue
                dest=(path.parent/unquote(url.path)).resolve() if url.path else path
                checked+=1
                if not dest.is_relative_to(root) or not dest.exists():
                    errors.append((path.relative_to(root),no,'missing local target'))
                elif source_paths is not None and dest.is_file() and dest.relative_to(root).as_posix() not in source_paths:
                    errors.append((path.relative_to(root),no,'local target excluded from source distribution'))
                elif url.fragment and dest.suffix.lower()=='.md':
                    anchors+=1
                    if dest not in known:
                        known[dest]=headings(dest.read_text())
                    if unquote(url.fragment) not in known[dest]:
                        errors.append((path.relative_to(root),no,'missing heading '+unquote(url.fragment)))
    print(len(paths),'Markdown files,',checked,'local links,',anchors,'anchors,',literals,'source paths,',len(errors),'failures')
    for path,line,reason in errors:
        print(f'{path}:{line} {reason}')
    return not errors


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--tree',type=Path,help='an extracted source distribution')
    args=cli.parse_args()
    root=(args.tree or Path(__file__).resolve().parents[1]).resolve()
    sources=None
    if args.tree:
        paths=sorted(root.rglob('*.md'))
    else:
        listed=subprocess.check_output(['git','ls-files','--cached','--others','--exclude-standard','-z'],cwd=root)
        sources={n.decode() for n in listed.split(b'\0') if n and (root/n.decode()).is_file()}
        paths=sorted(root/n for n in sources if n.lower().endswith('.md'))
    raise SystemExit(0 if audit(root,paths,sources) else 1)

