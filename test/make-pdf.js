// Writes small, valid PDFs for tests, so no real statement is ever needed.
// A page is a list of [x, y, text, options]: y counts down from the top, and
// { right: true } makes x the right-hand edge, as amounts are printed.
const WIDTH = { ' ': 278, ',': 278, '.': 278, '/': 278, '-': 333, '(': 333, ')': 333, i: 222, l: 222, t: 278, f: 278, r: 333, I: 278 };
const widthOf = (text, size) => ([...text].reduce((w, c) => w + (WIDTH[c] ?? (/[A-Z]/.test(c) ? 680 : 556)), 0) * size) / 1000;

export function makePdf(pages) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'];
  const kids = [];
  for (const page of pages) {
    const ops = page.map(([x, y, text, { size = 9, right = false } = {}]) => {
      const left = right ? x - widthOf(text, size) : x;
      const escaped = text.replace(/[\\()]/g, '\\$&').replace(/£/g, '\\243');
      return `BT /F1 ${size} Tf ${left.toFixed(2)} ${(792 - y).toFixed(2)} Td (${escaped}) Tj ET`;
    }).join('\n');
    objects.push(`<< /Length ${ops.length} >>\nstream\n${ops}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${objects.length} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
