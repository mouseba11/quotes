// The PDFs: a quote, an invoice and a purchase order share one layout. The business at the top, the document's name, number and
// dates on the right, who it is for, the text, the total, and (on an invoice) how to pay. Drafts are marked DRAFT across the page.
import PDFDocument from "pdfkit";
import { formatMoney, showDate, type Business } from "./core.ts";

export interface PdfInput {
  title: "Quote" | "Invoice" | "Purchase order";
  number: string | null;
  /** Label and value pairs shown under the number, for example ["Date", "17 Dec 2026"]. */
  facts: [string, string][];
  toLabel: string;
  to: { name: string; address: string; email: string; phone: string };
  body: string;
  amountCents: number;
  amountLabel: string;
  footer: string;
  draft: boolean;
  stamp: string | null;
}

const INK = "#1f2328";
const MUTED = "#59636e";
const LINE = "#d1d9e0";

export function renderPdf(business: Business, input: PdfInput): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 50, bufferPages: true, info: { Title: `${input.title} ${input.number ?? "draft"}`, Author: business.name } });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const right = left + width;

  // the business
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(18).text(business.name, left, 50, { width: width * 0.6 });
  const contact = [business.address, [business.phone, business.email].filter(Boolean).join("  ·  "),
    business.registrationNumber ? `${business.registrationLabel || "Registration"} ${business.registrationNumber}` : ""].filter(Boolean).join("\n");
  doc.font("Helvetica").fontSize(9).fillColor(MUTED).text(contact, { width: width * 0.6 });
  const afterBusiness = doc.y;

  // the document
  doc.font("Helvetica-Bold").fontSize(20).fillColor(INK).text(input.title.toUpperCase(), left, 50, { width, align: "right" });
  doc.font("Helvetica").fontSize(10).text(input.number ?? "Draft", { width, align: "right" });
  for (const [label, value] of input.facts) doc.fillColor(MUTED).text(`${label}: `, { width, align: "right", continued: true }).fillColor(INK).text(value);
  let y = Math.max(afterBusiness, doc.y) + 20;

  doc.moveTo(left, y).lineTo(right, y).strokeColor(LINE).stroke();
  y += 12;

  // who it is for
  doc.font("Helvetica").fontSize(9).fillColor(MUTED).text(input.toLabel.toUpperCase(), left, y);
  doc.font("Helvetica-Bold").fontSize(11).fillColor(INK).text(input.to.name);
  const toLines = [input.to.address, input.to.email, input.to.phone].filter(Boolean).join("\n");
  if (toLines) doc.font("Helvetica").fontSize(10).fillColor(INK).text(toLines);
  doc.moveDown(1.5);

  // the text
  doc.font("Helvetica").fontSize(10).fillColor(INK).text(input.body, left, doc.y, { width, lineGap: 2 });
  doc.moveDown(1.5);

  // the total
  if (doc.y > doc.page.height - doc.page.margins.bottom - 80) doc.addPage();
  y = doc.y;
  doc.moveTo(left, y).lineTo(right, y).lineWidth(1.5).strokeColor(INK).stroke();
  doc.font("Helvetica-Bold").fontSize(12).text(input.amountLabel, left, y + 10, { width: width / 2 });
  doc.text(formatMoney(input.amountCents, business.currencySymbol), left, y + 10, { width, align: "right" });
  doc.moveDown(2);

  if (input.footer.trim()) {
    doc.font("Helvetica").fontSize(9).fillColor(MUTED).text(input.footer, left, doc.y, { width });
  }
  if (input.stamp) {
    doc.font("Courier").fontSize(8).fillColor(MUTED).text(input.stamp, left, doc.page.height - doc.page.margins.bottom - 12, { width, align: "center", lineBreak: false });
  }
  if (input.draft) {
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.save().rotate(-30, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc.font("Helvetica-Bold").fontSize(96).fillColor("#b42318").opacity(0.12).text("DRAFT", 0, doc.page.height / 2 - 48, { width: doc.page.width, align: "center", lineBreak: false });
      doc.restore();
    }
  }
  doc.end();
  return done;
}

export function dateFact(label: string, date: string | null): [string, string][] {
  return date ? [[label, showDate(date)]] : [];
}
