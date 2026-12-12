import { NextResponse } from 'next/server';

const encoder = new TextEncoder();

const csvEscape = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
};

export const objectsToCsv = (
  rows: Array<Record<string, unknown>>,
  columns?: string[]
): string => {
  const headers = columns && columns.length > 0
    ? columns
    : Array.from(new Set(rows.flatMap((row) => Object.keys(row))));

  const lines: string[] = [headers.map(csvEscape).join(',')];

  for (const row of rows) {
    const line = headers.map((header) => csvEscape(row[header])).join(',');
    lines.push(line);
  }

  return lines.join('\n');
};

export const createCsvDownloadResponse = (
  csvContent: string,
  filename: string
): NextResponse => {
  return new NextResponse(csvContent, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
};

const escapePdfText = (value: string): string => {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
};

const PDF_LINES_PER_PAGE = 44;

const sanitizePdfLine = (line: string): string =>
  line.replace(/[^\x20-\x7E]/g, ' ').trim();

export const buildSimplePdf = (title: string, lines: string[]): Uint8Array => {
  const safeTitle = sanitizePdfLine(title) || 'REPORT';
  const safeBodyLines = lines.map(sanitizePdfLine).filter((line) => line.length > 0);

  const pageChunks: string[][] = [];
  for (let i = 0; i < safeBodyLines.length; i += PDF_LINES_PER_PAGE) {
    pageChunks.push(safeBodyLines.slice(i, i + PDF_LINES_PER_PAGE));
  }
  if (pageChunks.length === 0) {
    pageChunks.push([]);
  }

  const totalPages = pageChunks.length;
  const pageObjectIds = pageChunks.map((_, index) => 4 + index * 2);

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Count ${totalPages} /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] >>\nendobj\n`,
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  for (let pageIndex = 0; pageIndex < totalPages; pageIndex++) {
    const pageObjId = pageObjectIds[pageIndex];
    const contentObjId = pageObjId + 1;
    const headerText = pageIndex === 0 ? safeTitle : `${safeTitle} (continued)`;
    const pageLines = pageChunks[pageIndex];

    const contentParts: string[] = [
      'BT',
      '/F1 12 Tf',
      '50 760 Td',
      `(${escapePdfText(headerText)}) Tj`,
    ];

    if (pageLines.length > 0) {
      contentParts.push('/F1 10 Tf');
      contentParts.push('0 -22 Td');
      for (let i = 0; i < pageLines.length; i++) {
        if (i > 0) contentParts.push('0 -15 Td');
        contentParts.push(`(${escapePdfText(pageLines[i])}) Tj`);
      }
    }

    contentParts.push('ET');
    contentParts.push('BT');
    contentParts.push('/F1 9 Tf');
    contentParts.push('50 36 Td');
    contentParts.push(`(${escapePdfText(`Page ${pageIndex + 1} of ${totalPages}`)}) Tj`);
    contentParts.push('ET');

    const contentStream = `${contentParts.join('\n')}\n`;
    const contentLength = encoder.encode(contentStream).length;

    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${contentLength} >>\nstream\n${contentStream}endstream\nendobj\n`
    );
  }

  const parts: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let byteOffset = encoder.encode(parts[0]).length;

  for (const objectText of objects) {
    offsets.push(byteOffset);
    parts.push(objectText);
    byteOffset += encoder.encode(objectText).length;
  }

  const body = parts.join('');
  const xrefOffset = byteOffset;

  const xrefLines: string[] = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
  ];

  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }

  const trailer = [
    ...xrefLines,
    'trailer',
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    'startxref',
    String(xrefOffset),
    '%%EOF',
    '',
  ].join('\n');

  return encoder.encode(`${body}${trailer}`);
};

export const createPdfDownloadResponse = (
  pdfBytes: Uint8Array,
  filename: string
): NextResponse => {
  return new NextResponse(Buffer.from(pdfBytes), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
};
