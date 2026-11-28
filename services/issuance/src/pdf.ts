import { createHash, randomBytes } from 'node:crypto';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32 (no I, L, O, U)

/** Unique, non-sequential, human-typable certificate id, e.g. AH-2026-7Q3KX9ZB */
export function newCertificateId(now = new Date()): string {
  const bytes = randomBytes(5);
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return `AH-${now.getFullYear()}-${out}`;
}

export interface CertificateContent {
  certificateId: string; candidateName: string; enrollmentNo: string; courseName: string; centreName: string;
  marks?: number | null; issuedAt: Date; replaces?: string | null; verifyUrl: string;
}

/** Renders the certificate. `midway` is invoked half-way through rendering (fault-injection point). */
export async function renderCertificatePdf(c: CertificateContent, midway?: () => Promise<void>): Promise<{ pdf: Buffer; sha256: string }> {
  const qr = await QRCode.toBuffer(c.verifyUrl, { margin: 1, width: 220 });
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 50, info: { Title: `Certificate ${c.certificateId}`, Author: 'AlgoHire' } });
  const chunks: Buffer[] = [];
  doc.on('data', (d: Buffer) => chunks.push(d));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const w = doc.page.width, h = doc.page.height;
  doc.rect(20, 20, w - 40, h - 40).lineWidth(3).stroke('#1e3a8a');
  doc.fillColor('#1e3a8a').fontSize(34).text('Certificate of Completion', 0, 80, { align: 'center' });
  doc.fillColor('#334155').fontSize(14).text('This is to certify that', 0, 150, { align: 'center' });
  doc.fillColor('#0f172a').fontSize(30).text(c.candidateName, 0, 180, { align: 'center' });
  doc.fillColor('#334155').fontSize(14).text(`Enrollment No. ${c.enrollmentNo}`, 0, 222, { align: 'center' });

  if (midway) await midway();

  doc.fontSize(16).fillColor('#0f172a').text(`has successfully completed ${c.courseName}`, 0, 260, { align: 'center' });
  doc.fontSize(13).fillColor('#334155').text(`at ${c.centreName}${c.marks !== null && c.marks !== undefined ? ` with ${c.marks}% marks` : ''}`, 0, 290, { align: 'center' });
  doc.fontSize(11).text(`Issued ${c.issuedAt.toISOString().slice(0, 10)}`, 0, 320, { align: 'center' });
  if (c.replaces) doc.fontSize(10).fillColor('#b45309').text(`This certificate replaces ${c.replaces}`, 0, 340, { align: 'center' });

  doc.image(qr, w - 230, h - 240, { width: 160 });
  doc.fontSize(10).fillColor('#334155').text('Scan to verify', w - 230, h - 75, { width: 160, align: 'center' });
  doc.fontSize(12).fillColor('#0f172a').text(`Certificate ID: ${c.certificateId}`, 60, h - 110);
  doc.fontSize(9).fillColor('#64748b').text(`Verify at ${c.verifyUrl}`, 60, h - 90, { width: w - 320 });
  doc.end();
  const pdf = await done;
  return { pdf, sha256: createHash('sha256').update(pdf).digest('hex') };
}
