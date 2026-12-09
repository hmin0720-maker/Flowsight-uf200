"""src/ 의 index.html + JS 3개를 하나의 HTML로 묶어 dist/ 에 저장한다."""
import re, pathlib
root = pathlib.Path(__file__).parent
html = (root / 'src/index.html').read_text(encoding='utf8')
def inline(m):
    return '<script>\n' + (root / 'src' / m.group(1)).read_text(encoding='utf8') + '</script>'
out = re.sub(r'<script src="([\w.]+\.js)"></script>', inline, html)
(root / 'dist').mkdir(exist_ok=True)
(root / 'dist/underfill_simulator_v2.html').write_text(out, encoding='utf8')
print('dist/underfill_simulator_v2.html', len(out), 'bytes')
