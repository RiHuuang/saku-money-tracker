import { normalizeMerchant } from "./merchants";
import type { ImportRow } from "./importDraft";
import { detectBank } from "../worker/banks.js";
import type { ColoredAmount } from "./localStatementAI";

// Deterministic reading of text bank statements, with no AI.
//
// A page is accepted only when its running balance proves every row: opening balance (or the balance carried
// from the previous page) plus or minus each amount must land on every printed balance, and the last row must
// be covered by a printed balance or the closing balance. Anything else returns null and the page goes to the
// AI reader, so this path can only ever save neurons, never add a misread amount.

export type ParsedRow = Pick<ImportRow, "date" | "dateEvidence" | "name" | "cleanName" | "paymentMethod" | "amount" | "direction" | "activity" | "statementAccount" | "exactAmount" | "check" | "currency">;
export type PageResult = { rows: ParsedRow[]; balance: number; bank?: string };
export type StatementTotals = { opening?: number; closing?: number };

export function statementCurrency(text: string): string {
  const label = text.match(/\b(?:MATA\s+UANG|VALUTA)(?:\s*:\s*(RM|[A-Z]{3})\b|[ \t]+(RM|[A-Z]{3})[ \t]*\r?$)/im);
  const currency = (label?.[1] || label?.[2])?.toUpperCase();
  return currency === "RM" ? "MYR" : currency || "IDR";
}

export function isBriCmsStatement(text: string): boolean {
  return /LAPORAN TRANSAKSI FINANSIAL/i.test(text) && /Created By Cash Management System/i.test(text);
}

export function isDanamonSavingsStatement(text: string): boolean {
  return /\bCabang Danamon\b/i.test(text) && /\bIndonesian Rupiah\s*\(IDR\)/i.test(text)
    && /^Tabungan\s*\/\s*Savings\s+/im.test(text);
}

export function isMandiriCashManagementStatement(text: string): boolean {
  return /^Laporan Rekening Koran\s+\(Account Statement Report\)/im.test(text)
    && /^Currency[ \t]+IDR[ \t]*$/im.test(text)
    && /^Posting Date\s+Remark\s+(?:Reference No\s+)?Debit\s+Credit\s+Balance[ \t]*$/im.test(text);
}

const maybankConsolidatedClosing = /^Maybank[ \t]+Tabungan\/[ \t]*Tabungan[ \t]+iB[ \t]+IDR[ \t]+(\S+)[ \t]*$/im;

export function isMaybankConsolidatedSavings(text: string): boolean {
  return /\bRINGKASAN ALOKASI ASET\b/i.test(text) && maybankConsolidatedClosing.test(text);
}

export type TextPiece = { str: string; transform: number[]; width: number };

// pdf.js text items to lines, top to bottom. Parts of one row share a baseline give or take half a glyph, even
// across any fixed grid line, so rows cluster by distance. Rotated text is a watermark (BRI tiles its logo
// diagonally); table text is never rotated.
export function pageLines(items: readonly TextPiece[]): string[] {
  const lines: { y: number; reach: number; parts: TextPiece[] }[] = [];
  const level = items.filter(({ transform: [a, b] }) => Math.abs(b) <= Math.abs(a) * 0.05);
  for (const item of level.sort((p, q) => q.transform[5] - p.transform[5])) {
    const line = lines[lines.length - 1];
    const reach = Math.max(2, Math.abs(item.transform[3]) / 2);
    if (line && line.y - item.transform[5] <= Math.min(line.reach, reach)) line.parts.push(item);
    else lines.push({ y: item.transform[5], reach, parts: [item] });
  }
  return lines.map(({ parts }) => {
    let right = -Infinity;
    return parts.sort((p, q) => p.transform[4] - q.transform[4]).map((part) => {
      const gap = part.transform[4] - right;
      right = Math.max(right, part.transform[4] + part.width);
      return `${gap > 2 ? " " : ""}${part.str}`;
    }).join("").trim();
  }).filter(Boolean);
}

const MONTHS: Record<string, number> = { jan: 1, januari: 1, january: 1, feb: 2, februari: 2, february: 2, mar: 3, maret: 3, march: 3, apr: 4, april: 4, mei: 5, may: 5, jun: 6, juni: 6, june: 6, jul: 7, juli: 7, july: 7, agu: 8, agt: 8, agustus: 8, aug: 8, august: 8, sep: 9, sept: 9, september: 9, okt: 10, oktober: 10, oct: 10, october: 10, nov: 11, november: 11, des: 12, desember: 12, dec: 12, december: 12 };
const OPENING = /\b(?:saldo\s+(?:awal|sebelumnya|bulan\s+lalu)|opening\s+balance|beginning\s+balance|previous\s+balance)\b/i;
const CLOSING = /\b(?:saldo\s+akhir|closing\s+balance|ending\s+balance)\b/i;
const SUMMARY = /\b(?:mutasi\s+(?:cr|db|debet|kredit)|total\s+(?:mutasi|debit|kredit|credit|debet)|jumlah\s+(?:debit|kredit|mutasi))\b/i;
const FOOTER = /\b(?:halaman|page\s+\d|bersambung|continued|keterangan|tanggal\s+transaksi|catatan|disclaimer|www\.|https?:)/i;
const DEBIT = /^(?:DB|D|DEBIT|DEBET|DR)$/i;
const CREDIT = /^(?:CR|K|KREDIT|CREDIT)$/i;

// Money is printed with a decimal part or thousands groups, so reference numbers and branch codes never read as money.
// Returns sen (hundredths) to keep the chain exact, or null when the token isn't money.
export function moneyToken(raw: string): { sen: number; sign: -1 | 0 | 1 } | null {
  let token = raw.trim();
  let sign: -1 | 0 | 1 = 0;
  if (/^[+-]/.test(token)) { sign = token.startsWith("-") ? -1 : 1; token = token.slice(1); }
  token = token.replace(/^(?:Rp\.?|IDR)/i, "");
  if (/^-/.test(token)) { sign = -1; token = token.slice(1); }
  // BSI's older statements print debits with a trailing minus: 303,201.91-
  if (!sign && /\d-$/.test(token)) { sign = -1; token = token.slice(0, -1); }
  let whole: string, fraction = "00";
  if (/^\d{1,3}(?:,\d{3})*\.\d{2}$/.test(token)) [whole, fraction] = [token.slice(0, -3).replace(/,/g, ""), token.slice(-2)];
  else if (/^\d{1,3}(?:\.\d{3})*,\d{2}$/.test(token)) [whole, fraction] = [token.slice(0, -3).replace(/\./g, ""), token.slice(-2)];
  else if (/^\d+\.\d{2}$/.test(token)) [whole, fraction] = [token.slice(0, -3), token.slice(-2)];
  else if (/^\d{1,3}(?:\.\d{3})+$/.test(token)) whole = token.replace(/\./g, "");
  // Three digits after a comma are a thousands group, never sen (sen always have two).
  else if (/^\d{1,3}(?:,\d{3})+$/.test(token)) whole = token.replace(/,/g, "");
  else return null;
  const sen = Number(whole) * 100 + Number(fraction);
  return Number.isSafeInteger(sen) ? { sen, sign } : null;
}

function resolveYear(month: number, reviewMonth: string, printedYear?: number) {
  if (printedYear) return printedYear < 100 ? 2000 + printedYear : printedYear;
  const year = Number(reviewMonth.slice(0, 4)), review = Number(reviewMonth.slice(5, 7));
  if (review === 1 && month === 12) return year - 1;
  if (review === 12 && month === 1) return year + 1;
  return year;
}

// A row starts with its date: 02/10, 02-10-2026, 2 Okt, 02 OCT 2026, 2026-10-02. The year repeats the first
// separator, so "03/10 2061" is 3 October followed by a transaction code, not a date in 2061.
function readDate(body: string, reviewMonth: string) {
  const iso = body.match(/^(\d{4})-(\d{2})-(\d{2})(?=\s|$)/);
  const match = iso || body.match(/^(\d{1,2})([/\-. ])(\d{1,2}|[A-Za-z]{3,9})(?:\2(\d{4}|\d{2}))?(?=\s|$)/);
  if (!match) return null;
  const [dayText, monthText, yearText] = iso ? [iso[3], iso[2], iso[1]] : [match[1], match[3], match[4]];
  const day = Number(dayText);
  const month = /^\d+$/.test(monthText) ? Number(monthText) : MONTHS[monthText.toLowerCase()] || 0;
  if (!month || month > 12 || day < 1 || day > 31 || !/^\d{4}-\d{2}$/.test(reviewMonth)) return null;
  const year = resolveYear(month, reviewMonth, yearText ? Number(yearText) : undefined);
  const value = new Date(Date.UTC(year, month - 1, day));
  if (value.getUTCDate() !== day) return null;
  // "DD MM" with only a space between could be a row number and a day; anything else is unmistakably a date.
  const unmistakable = !!(iso || yearText || match[2] !== " " || !/^\d+$/.test(monthText));
  return { date: value.toISOString().slice(0, 10), evidence: match[0], rest: body.slice(match[0].length).trim(), unmistakable };
}

// Mandiri and BSI print a row number first ("1 01 Okt 2026", "1 2026-10-01"). The number is skipped only when an
// unmistakable date follows it, so "1 01 Okt" is never read as 1 January.
export function leadingDate(line: string, reviewMonth: string): { date: string; evidence: string; rest: string } | null {
  const numbered = line.match(/^\d{1,4}\s+(?=\d)/);
  const afterNumber = numbered ? readDate(line.slice(numbered[0].length), reviewMonth) : null;
  const dated = afterNumber?.unmistakable ? afterNumber : readDate(line, reviewMonth);
  return dated && { date: dated.date, evidence: dated.evidence, rest: dated.rest };
}

// Permata ME history prints an unsigned red/green amount immediately below its dated row.
// Use exact local date, amount and ink evidence only when it identifies one cloud row unambiguously.
export function applyPermataScreenDirections<T extends Pick<ImportRow, "date" | "amount" | "direction" | "activity" | "check">>(
  cloudRows: T[], orderedText: string, colors: readonly ColoredAmount[], reviewMonth: string,
): T[] {
  const lines = orderedText.split(/\r?\n/);
  const evidence = colors.flatMap((item) => {
    const printedDate = lines[item.rowIndex - 1]?.trim() || "";
    const date = /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(printedDate) ? leadingDate(printedDate, reviewMonth) : null;
    const printedAmount = /^IDR\s+(\d{1,3}(?:\.\d{3})*,\d{2})$/.exec(item.text);
    const amount = printedAmount && moneyToken(printedAmount[1]);
    if (!date || !amount || !lines[item.rowIndex]?.includes(item.text)) return [];
    const rupiah = Math.round(amount.sen / 100);
    return Number.isSafeInteger(rupiah) && rupiah > 0 ? [{ date: date.date, amount: rupiah, direction: item.direction }] : [];
  });
  return cloudRows.map((row) => {
    const matches = evidence.filter((item) => item.date === row.date && item.amount === row.amount);
    if (matches.length !== 1 || cloudRows.filter((item) => item.date === row.date && item.amount === row.amount).length !== 1 || matches[0].direction === row.direction) return row;
    return { ...row, direction: matches[0].direction, activity: "unknown", check: "direction" };
  });
}

// An explicit single-year month range can complete a scanned BNI row's abbreviated date.
// Neither the selected review month nor an isolated account/reference year supplies evidence.
export function dateFromStatementHeader(evidence: string, header: string, bank: string): string {
  if (bank !== "bni" || detectBank(header) !== "bni") return "";
  const periods = [...header.matchAll(/\b([a-z]{3,9})\s*[-–—]\s*([a-z]{3,9})\s+(20\d{2})\b/gi)];
  if (periods.length !== 1 || new Set(header.match(/\b20\d{2}\b/g)).size !== 1) return "";
  const [, start, end, year] = periods[0];
  const from = MONTHS[start.toLowerCase()] || 0, to = MONTHS[end.toLowerCase()] || 0;
  const row = evidence.trim().match(/^(\d{1,2})[ /.-]([a-z]{3,9}|\d{1,2})$/i);
  if (!from || !to || to < from || !row) return "";
  const month = MONTHS[row[2].toLowerCase()] || Number(row[2]);
  if (!Number.isInteger(month) || month < from || month > to) return "";
  return leadingDate(`${row[1]}/${month}/${year}`, `${year}-01`)?.date || "";
}

// Trailing money and direction markers: "… 50,000.00 DB 1,184,567.89".
function trailing(rest: string) {
  const words = rest.split(/\s+/).filter(Boolean);
  const tail: { kind: "money"; sen: number; sign: -1 | 0 | 1 }[] = [];
  let marker: -1 | 0 | 1 = 0;
  let cut = words.length;
  while (cut > 0 && tail.length < 3) {
    const word = words[cut - 1];
    const money = moneyToken(word);
    if (money) { tail.unshift({ kind: "money", ...money }); cut--; continue; }
    // "IDR 150.000 IDR 2.850.000": a currency word belongs to the amount after it.
    if (tail.length && /^(?:Rp\.?|IDR)$/i.test(word)) { cut--; continue; }
    // The marker sits after the amount ("45,500.00 DB") or between amount and balance ("500,000.00 DB 1,500,000.00").
    if (DEBIT.test(word) && !marker && tail.length < 2) { marker = -1; cut--; continue; }
    if (CREDIT.test(word) && !marker && tail.length < 2) { marker = 1; cut--; continue; }
    break;
  }
  return { description: words.slice(0, cut).join(" "), tail, marker };
}

export function statementTotals(text: string): StatementTotals {
  const totals: StatementTotals = {};
  for (const line of text.split("\n")) {
    const opening = line.match(OPENING);
    const label = opening ?? line.match(CLOSING);
    if (!label) continue;
    const kind = opening ? "opening" : "closing";
    // Maybank prints a second summary field on the same line as the opening balance.
    const labeledAmount = line.slice(label.index! + label[0].length).match(/^\s*:\s*(?:(?:IDR|Rp\.?)\s+)?(\S+)/i);
    const money = labeledAmount ? moneyToken(labeledAmount[1]) : line.trim().split(/\s+/).map(moneyToken).filter(Boolean).at(-1);
    if (!money) continue;
    const rupiah = Math.round((money.sign === -1 ? -money.sen : money.sen) / 100);
    if (kind === "opening" && totals.opening === undefined) totals.opening = rupiah;
    if (kind === "closing") totals.closing = rupiah;
  }
  return totals;
}

const activityFor = (name: string, direction: "income" | "expense"): ImportRow["activity"] => {
  if (/^(?:pengisian\s+celengan|penarikan\s+(?:dari\s+celengan|ke\s+tabungan\s+utama))\b/i.test(name)) return "transfer";
  if (/\b(?:biaya|adm(?:in)?|fee|pajak|tax|materai|meterai)\b/i.test(name)) return "fee";
  if (/\b(?:bunga|interest|bagi\s+hasil)\b/i.test(name)) return direction === "income" ? "interest" : "fee";
  if (/\bkartu\s+kredit\b|\bcredit\s+card\s+payment\b/i.test(name) && direction === "expense") return "card_payment";
  if (/\b(?:flazz|top[\s-]?up|isi\s+saldo)\b/i.test(name)) return "topup";
  return direction === "income" ? "income" : "purchase";
};

/**
 * Reads one text page. `carry` is the balance (in sen) the previous page ended on, if any.
 * Returns null when the page can't be proven line by line.
 */
export function parseStatementPage(text: string, reviewMonth: string, carry?: number): PageResult | null {
  if (statementCurrency(text) !== "IDR") return null;
  if (isJeniusStatementPage(text)) return parseJeniusPage(text, reviewMonth);
  if (/^RINGKASAN REKENING MAYBANK TABUNGAN\b/im.test(text) && /^TRANSAKSI REKENING (?:MAYBANK )?TABUNGAN\b/im.test(text)) return parseMaybankSavingsPage(text, carry);
  if ((/LAPORAN TRANSAKSI FINANSIAL/i.test(text) && /Britama|BRImo/i.test(text)) || isBriCmsStatement(text)) return parseBriStatement([text], reviewMonth)?.[0] ?? null;
  if (/Remaining Balance/i.test(text) && /bluAccount/i.test(text)) return parseBluPage(text, reviewMonth);
  if (/BANK STATEMENT|REKENING KORAN/i.test(text) && /END BALANCE \(IDR\)|SALDO AKHIR \(IDR\)/i.test(text)) return parseSeaBankPage(text, reviewMonth, carry);
  const permataPeriod = text.match(/\bPeriode[ \t]+Laporan[ \t]*:?[ \t]*(\d{1,2} [A-Z]{3,9} 20\d{2})[ \t]*[-–][ \t]*(\d{1,2} [A-Z]{3,9} 20\d{2})\b/i);
  if (permataPeriod && detectBank(text) === "permata") {
    const start = leadingDate(permataPeriod[1], reviewMonth)?.date;
    const end = leadingDate(permataPeriod[2], reviewMonth)?.date;
    if (!start || !end || start > end) return null;
    const read = parseBalancePage(text, start.slice(0, 7), carry);
    return read && read.rows.every(row => row.date >= start && row.date <= end) ? read : null;
  }
  return parseSuperbankClosurePage(text, reviewMonth, carry) || parseBalancePage(text, reviewMonth, carry);
}

function parseMaybankSavingsPage(text: string, carry?: number): PageResult | null {
  const table = text.match(/^(?:TGL\.|TANGGAL)[ \t]+KODE[ \t]+KETERANGAN[ \t]+DEBIT[ \t]+KREDIT[ \t]+SALDO[ \t]*\r?$/im);
  if (!table || table.index === undefined) return null;
  const summary = text.slice(0, table.index);
  const opening = summary.match(/^SALDO AWAL[ \t]*:[ \t]*(\S+)/im)?.[1];
  const closing = summary.match(/^SALDO AKHIR[ \t]*:[ \t]*(\S+)/im)?.[1];
  const admin = summary.match(/^BIAYA ADMINISTRASI[ \t]*:[ \t]*(\S+)/im)?.[1];
  const credit = summary.match(/^TOTAL\/JUMLAH TRANS\.[ \t]+KREDIT[ \t]*:[ \t]*(\d+)[ \t]*\/[ \t]*(\S+)/im);
  const debit = summary.match(/^TOTAL\/JUMLAH TRANS\.[ \t]+DEBIT[ \t]*:[ \t]*(\d+)[ \t]*\/[ \t]*(\S+)/im);
  if (!opening || !closing || !admin || !credit || !debit) return null;
  const statementDate = summary.match(/\bTANGGAL REKENING[ \t]*:[ \t]*(\d{2}\/\d{2}\/20\d{2})/i)?.[1];
  if (!statementDate) return null;
  const month = statementDate.slice(-4) + "-" + statementDate.slice(3, 5);
  const body = text.slice(table.index + table[0].length).split(/^Salinan Laporan Keuangan\b/im)[0];
  const result = parseBalancePage(`SALDO AWAL ${opening}\n${body}\nSALDO AKHIR ${closing}`, month, carry);
  if (!result) return null;
  const credits = { count: 0, sen: 0 }, debits = { count: 0, sen: 0 };
  let adminSen = 0;
  for (const row of result.rows) {
    const sen = Math.round(row.exactAmount! * 100);
    if (row.direction === "expense" && /^GT01\s+BIAYA ADM\b/i.test(row.name)) adminSen += sen;
    else {
      const group = row.direction === "income" ? credits : debits;
      group.count++;
      group.sen += sen;
    }
  }
  // Maybank prints account administration separately from its debit total.
  return adminSen === moneyToken(admin)?.sen
    && credits.count === Number(credit[1]) && credits.sen === moneyToken(credit[2])?.sen
    && debits.count === Number(debit[1]) && debits.sen === moneyToken(debit[2])?.sen ? result : null;
}

export function isJeniusStatementPage(text: string) {
  return /^E-STATEMENT\s+\p{L}+\s+20\d{2}\b/imu.test(text) && /^PT Bank SMBC Indonesia Tbk\b/im.test(text);
}

// Jenius resets the opening balance for each account. The main account prints
// signed movements and section totals; savings can also print row balances.
function parseJeniusPage(text: string, month: string): PageResult | null {
  const rows: ParsedRow[] = [];
  let account = "", balance: number | undefined, closing: number | undefined;
  let credit = 0, debit = 0, expectedCredit: number | undefined, expectedDebit: number | undefined;
  let lastRow: ParsedRow | undefined;
  const readAmount = (raw: string) => moneyToken(/^[+-]?\d+$/.test(raw) ? raw + ".00" : raw);
  for (const line of text.split("\n").map((line) => line.trim().replace(/\s+/g, " "))) {
    const incoming = line.match(/^(.+?)\s+Transaksi Masuk\s*:\s*(\+?[\d.,]+)\b/i);
    const outgoing = line.match(/\bTransaksi Keluar\s*:\s*(-?[\d.,]+)\b/i);
    if (incoming) {
      if (account) return null;
      const heading = incoming[1];
      account = /^Saldo Aktif IDR\b/i.test(heading) ? "Saldo Aktif" : heading.replace(/\s+Nomor Kartu$/i, "");
      if (/^Saldo Aktif\b/i.test(heading) && account !== "Saldo Aktif") return null;
      expectedCredit = readAmount(incoming[2])?.sen;
      expectedDebit = undefined;
      credit = 0; debit = 0;
    }
    if (outgoing && account) expectedDebit = readAmount(outgoing[1])?.sen;
    const start = line.match(/^SALDO SEBELUMNYA ([\d.,]+)$/i);
    if (start) {
      if (!account || balance !== undefined || expectedCredit === undefined || expectedDebit === undefined) return null;
      balance = readAmount(start[1])?.sen;
      if (balance === undefined) return null;
    }
    const end = line.match(/^SALDO AKHIR ([\d.,]+)$/i);
    if (end) {
      if (balance === undefined || balance !== readAmount(end[1])?.sen || credit !== expectedCredit || debit !== expectedDebit) return null;
      closing = balance;
      account = ""; balance = undefined; lastRow = undefined;
    }
    const date = leadingDate(line, month);
    if (!date) {
      if (lastRow && /\b(?:Transfer Masuk|Transfer Keluar|Bifast Incoming|Bifast Outgoing)$/i.test(line)) lastRow.activity = "transfer";
      continue;
    }
    const columns = date.rest.match(/^(.+?)\s+([+-][\d.,]+)(?:\s+([\d.,]+))?$/);
    if (!account || balance === undefined || !columns) return null;
    const amount = readAmount(columns[2]);
    if (!amount?.sen) return null;
    const direction = amount.sign === 1 ? "income" : "expense";
    if (direction === "income") credit += amount.sen;
    else debit += amount.sen;
    balance += amount.sign * amount.sen;
    if (columns[3] && balance !== readAmount(columns[3])?.sen) return null;
    const name = columns[1].replace(/^\d{2}:\d{2}(?::\d{2})?\s+/, "").replace(/^\d{2}\s+(?=Bunga\b|Pajak\b)/i, "");
    lastRow = { ...parsedRow(date.date, date.evidence, name, amount.sen, direction), statementAccount: account };
    if (lastRow.activity === "purchase") lastRow.activity = "unknown";
    rows.push(lastRow);
  }
  return !account && closing !== undefined ? { rows, balance: closing } : null;
}

// On closure Superbank prints the final zero balance on each row of the same posting.
// Prove the complete Celengan section against its signed debit and credit totals.
export function parseSuperbankClosurePage(text: string, month: string, carry?: number): PageResult | null {
  if (!/\bPT Super Bank Indonesia\b/i.test(text) || statementCurrency(text) !== "IDR") return null;
  const lines = text.split("\n").map((line) => line.replace(/\s+/g, " ").trim());
  const totals = lines.filter((line) => /^-Rp\S+\s+\+Rp\S+\s+Rp0,00$/i.test(line));
  if (totals.length !== 1) return null;
  const [debit, credit] = totals[0].split(/\s+/).map(moneyToken);
  if (!debit || !credit || debit.sen < credit.sen) return null;
  const opening = debit.sen - credit.sen;
  if (carry !== undefined && carry !== opening) return null;

  const summaryIndex = lines.indexOf(totals[0]);
  if (lines.slice(summaryIndex + 1).some((line) => leadingDate(line, month))) return null;
  const transactions = lines.slice(0, summaryIndex).filter((line) => leadingDate(line, month));
  const closure = transactions.slice(-3).map((line) => leadingDate(line, month)!);
  const postingKinds = [/^Bunga Didapat \+Rp\S+ Rp0,00$/i, /^Pajak atas Bunga -Rp\S+ Rp0,00$/i, /^Penarikan ke Tabungan Utama -Rp\S+ Rp0,00$/i];
  if (closure.length !== 3 || closure.some((row, i) => row.date !== closure[0].date || !postingKinds[i].test(row.rest))) return null;
  transactions[transactions.length - 3] = transactions[transactions.length - 3].replace(/\s+Rp0,00$/i, "");
  transactions[transactions.length - 2] = transactions[transactions.length - 2].replace(/\s+Rp0,00$/i, "");
  const read = parseBalancePage(transactions.join("\n"), month, opening);
  if (!read || read.balance !== 0) return null;
  let incoming = 0, outgoing = 0;
  for (const row of read.rows) {
    const cents = Math.round(row.exactAmount! * 100);
    if (row.direction === "income") incoming += cents; else outgoing += cents;
    row.statementAccount = "Celengan";
  }
  return incoming === credit.sen && outgoing === debit.sen ? read : null;
}

function parseBalancePage(text: string, reviewMonth: string, carry?: number): PageResult | null {
  const lines = text.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  let balance = carry;
  let verified = carry !== undefined;
  const rows: (ParsedRow & { extra: string[] })[] = [];
  let open: (ParsedRow & { extra: string[] }) | null = null;
  for (const line of lines) {
    if (OPENING.test(line)) {
      // The final BCA and OCBC pages repeat the document's opening in their summaries.
      // Its closing is still checked below against the carried running balance.
      if (rows.length && /^SALDO AWAL(?:\s*\/\s*PREVIOUS BALANCE)?\s*:/i.test(line)) continue;
      const money = line.split(" ").map(moneyToken).filter(Boolean).slice(-1)[0];
      // No amount: a column title ("… Saldo Akhir"), not a balance. Rows still need a proven opening.
      if (!money) continue;
      const value = money.sign === -1 ? -money.sen : money.sen;
      if (balance !== undefined && balance !== value) return null;
      balance = value; verified = true; open = null;
      continue;
    }
    if (CLOSING.test(line)) {
      const money = line.split(" ").map(moneyToken).filter(Boolean).slice(-1)[0];
      if (!money) continue;
      if (balance === undefined) return null;
      if (balance !== (money.sign === -1 ? -money.sen : money.sen)) return null;
      verified = true; open = null;
      continue;
    }
    if (SUMMARY.test(line)) { open = null; continue; }
    const dated = leadingDate(line, reviewMonth);
    if (!dated) {
      // A wrapped time ("08:15:00 WIB") belongs to the row's date, not its description.
      if (open && /^\d{1,2}:\d{2}(?::\d{2})?(?:\s*WI(?:B|TA?))?$/i.test(line)) continue;
      if (open && /^REKENING TAHAPAN/m.test(text)) {
        if (FOOTER.test(line)) { open = null; continue; }
        // BCA repeats the amount, then prints a note and recipient underneath.
        if (moneyToken(line) || /^\d+$/.test(line) || /^QRP?\s*\d+$/i.test(line)) continue;
        const continuation = line.replace(/^0+\.00\s*/, "");
        if (open.extra.length < 4) open.extra.push(continuation);
        continue;
      }
      // Up to two description lines follow a row (BCA prints the other party's name below the type).
      if (open && open.extra.length < 2 && !FOOTER.test(line) && !line.split(" ").some((word) => moneyToken(word))) open.extra.push(line);
      else open = null;
      continue;
    }
    const { description, tail, marker } = trailing(dated.rest);
    // Split Debet/Kredit columns print a zero in the unused one; the running balance then proves the direction.
    if (tail.length === 3 && !tail[0].sen !== !tail[1].sen) tail.splice(tail[0].sen ? 1 : 0, 1);
    // A dated line with no amount (a header or a wrapped reference) can't be proven.
    if (!tail.length || tail.length > 2 || !description) return null;
    if (balance === undefined) return null;
    const amount = tail[0];
    const printedBalance = tail.length === 2 ? tail[1] : undefined;
    const bcaDirection = /\b(?:TRSF E-BANKING|BI-FAST) CR\b|^KR OTOMATIS\b|^SETORAN PEMINDAHAN\b|^BUNGA\b/i.test(description) ? 1
      : /\b(?:TRSF E-BANKING|BI-FAST) DB\b|^DB OTOMATIS\b|^BIAYA ADM\b/i.test(description) ? -1 : 0;
    // BIF TRANSFER DR means "from", while the row's CR column means money in.
    let sign = bcaDirection || marker || amount.sign;
    if (!sign && printedBalance) {
      const target = printedBalance.sign === -1 ? -printedBalance.sen : printedBalance.sen;
      sign = target - balance === amount.sen ? 1 : balance - target === amount.sen ? -1 : 0;
    }
    if (!sign || !amount.sen) return null;
    balance += sign * amount.sen;
    if (printedBalance) {
      if (balance !== (printedBalance.sign === -1 ? -printedBalance.sen : printedBalance.sen)) return null;
      verified = true;
    } else verified = false;
    const rupiah = Math.round(amount.sen / 100);
    const direction = sign > 0 ? "income" : "expense";
    open = { date: dated.date, dateEvidence: dated.evidence, name: description.slice(0, 100), cleanName: "", paymentMethod: "", amount: rupiah, exactAmount: amount.sen / 100, direction, activity: activityFor(description, direction), extra: [] };
    rows.push(open);
  }
  if (!rows.length || !verified || balance === undefined) return null;
  return {
    balance,
    rows: rows.map(({ extra, ...row }) => {
      const name = [row.name, ...extra].join(" ").replace(/\s+/g, " ").trim().slice(0, 100);
      const description = extra.length ? (/^REKENING TAHAPAN/m.test(text) ? extra.slice(-1)[0]! : extra.join(" ")) : row.name;
      const clean = normalizeMerchant(description).slice(0, 60);
      return { ...row, name, cleanName: clean && !/\d{4}/.test(clean) ? clean : "" };
    }),
  };
}

function parsedRow(date: string, evidence: string, name: string, sen: number, direction: "income" | "expense"): ParsedRow {
  return { date, dateEvidence: evidence, name: name.slice(0, 100), cleanName: normalizeMerchant(name).slice(0, 60), paymentMethod: "", amount: Math.round(sen / 100), exactAmount: sen / 100, direction, activity: activityFor(name, direction) };
}

export function parseMandiriCashManagement(pages: readonly (readonly TextPiece[])[], cover: string): PageResult[] | null {
  if (!isMandiriCashManagementStatement(cover) || !pages.some(page => page.some(item => /\bMCM\b/.test(item.str)))) return null;
  const period = cover.match(/^Period[ \t]+(\d{1,2} [A-Za-z]{3} 20\d{2})\s*[-–]\s*(\d{1,2} [A-Za-z]{3} 20\d{2})\s*$/im);
  const start = period && leadingDate(period[1], "2000-01")?.date;
  const end = period && leadingDate(period[2], "2000-01")?.date;
  const opening = moneyToken(cover.match(/^Opening Balance[ \t]+(\S+)[ \t]*$/im)?.[1] || "");
  if (!start || !end || start > end || !opening) return null;

  const header = pages[0].find(item => item.str.trim() === "Remark");
  if (!header) return null;
  const labelX = (label: string) => pages[0].find(item => item.str.trim() === label
    && Math.abs(item.transform[5] - header.transform[5]) <= 9)?.transform[4];
  const remark = header.transform[4], reference = labelX("Reference"), debitX = labelX("Debit");
  const creditX = labelX("Credit"), balanceX = labelX("Balance");
  if (reference === undefined || debitX === undefined || creditX === undefined || balanceX === undefined
    || !(remark < reference && reference < debitX && debitX < creditX && creditX < balanceX)) return null;

  const footer = pageLines(pages[pages.length - 1]).join("\n");
  const footerToken = (label: string) => footer.match(new RegExp(`^${label}[ \\t]+(\\S+)[ \\t]*$`, "im"))?.[1] || "";
  const closing = moneyToken(footerToken("Closing Balance"));
  const totalDebit = moneyToken(footerToken("Total Amount Debited")), totalCredit = moneyToken(footerToken("Total Amount Credited"));
  const debitCount = footerToken("No of Debit"), creditCount = footerToken("No of Credit");
  if (!closing || !totalDebit || !totalCredit || totalDebit.sign === -1 || totalCredit.sign === -1
    || !/^\d+$/.test(debitCount) || !/^\d+$/.test(creditCount)) return null;

  let balance = opening.sen * (opening.sign || 1);
  let debits = 0, credits = 0, totalOut = 0, totalIn = 0;
  const results: PageResult[] = [];
  // The PDF emits each transaction in column order. Its wrapped remark can sit above and below the posting date.
  for (const items of pages) {
    const rows: ParsedRow[] = [];
    let transaction: { date: string; evidence: string; parts: TextPiece[]; debit?: number; credit?: number } | undefined;
    for (const item of items) {
      const x = item.transform[4], value = item.str.trim();
      if (!value) continue;
      if (x < remark - 3 && /^\d{2}\/\d{2}\/20\d{2}\b/.test(value)) {
        const dated = leadingDate(value, end.slice(0, 7));
        if (transaction || !dated || dated.date < start || dated.date > end) return null;
        transaction = { ...dated, parts: [] };
      } else if (transaction && x >= remark - 3 && x < reference - 3) {
        transaction.parts.push(item);
      } else if (transaction && x >= debitX - 3) {
        const amount = moneyToken(value);
        if (!amount) return null;
        if (x < creditX - 3) {
          if (transaction.debit !== undefined || amount.sign === -1) return null;
          transaction.debit = amount.sen;
        } else if (x < balanceX - 3) {
          if (transaction.credit !== undefined || amount.sign === -1) return null;
          transaction.credit = amount.sen;
        } else {
          const { date, evidence, parts, debit, credit } = transaction;
          if (debit === undefined || credit === undefined || !!debit === !!credit || !parts.length) return null;
          balance += credit - debit;
          if (balance !== amount.sen * (amount.sign || 1)) return null;
          debits += Number(!!debit);
          credits += Number(!!credit);
          totalOut += debit;
          totalIn += credit;
          rows.push(parsedRow(date, evidence, pageLines(parts).join(" "), debit || credit, debit ? "expense" : "income"));
          transaction = undefined;
        }
      }
    }
    if (transaction) return null;
    results.push({ rows, balance, bank: "mandiri" });
  }
  return debits + credits > 0 && debits === Number(debitCount) && credits === Number(creditCount)
    && totalOut === totalDebit.sen && totalIn === totalCredit.sen && balance === closing.sen * (closing.sign || 1) ? results : null;
}

export function parseMaybankConsolidatedSavings(pages: readonly string[]): PageResult[] | null {
  const cover = pages[0] || "";
  if (!isMaybankConsolidatedSavings(cover)) return null;
  const period = cover.match(/Periode[ \t]+Laporan[ \t]*:[ \t]*(\d{1,2})(?:\/(\d{2})\/(20\d{2}))?\s*[-–]\s*(\d{2}\/\d{2}\/20\d{2})\b/i);
  if (!period) return null;
  const end = leadingDate(period[4], "2000-01")?.date;
  const start = end && leadingDate(`${period[1]}/${period[2] || end.slice(5, 7)}/${period[3] || end.slice(0, 4)}`, end.slice(0, 7))?.date;
  const closing = moneyToken(cover.match(maybankConsolidatedClosing)?.[1] || "");
  if (!start || !end || start > end || !closing) return null;

  let balance: number | undefined;
  let debit = 0, credit = 0, adjustmentNet = 0, verifiedTotals = false;
  const results: PageResult[] = [];
  for (const page of pages) {
    const rows: ParsedRow[] = [];
    for (const raw of page.split("\n")) {
      const line = raw.trim();
      const opening = line.match(/^Saldo Awal\s*:?\s+(\S+)$/i);
      if (opening) {
        const amount = moneyToken(opening[1]);
        if (!amount || balance !== undefined) return null;
        balance = amount.sen * (amount.sign || 1);
        continue;
      }
      if (balance === undefined) continue;
      const total = line.match(/^Total[ \t]+(\S+)[ \t]+(\S+)$/i);
      if (total) {
        if (verifiedTotals || moneyToken(total[1])?.sen !== debit || moneyToken(total[2])?.sen !== credit) return null;
        verifiedTotals = true;
        continue;
      }
      if (!/^\d{2}\/\d{2}\/20\d{2}\b/.test(line)) continue;
      const date = leadingDate(line, end.slice(0, 7));
      if (!date || date.date < start || date.date > end || verifiedTotals) return null;
      const columns = date.rest.match(/^(.+?)\s+(\S+)\s+(\S+)\s+(\S+)$/);
      if (!columns) return null;
      const [, name, debitText, creditText, balanceText] = columns;
      const out = moneyToken(debitText), incoming = moneyToken(creditText), printed = moneyToken(balanceText);
      if (!out || !incoming || !printed || !!out.sen === !!incoming.sen || (out.sen && out.sign !== -1) || incoming.sign === -1) return null;
      const change = incoming.sen - out.sen;
      debit += out.sen;
      credit += incoming.sen;
      if (/^INTEREST ADJUST (?:DR|CR)$/i.test(name)) {
        if (printed.sen || /DR$/i.test(name) !== (change < 0)) return null;
        adjustmentNet += change;
        continue;
      }
      balance += change;
      if (balance !== printed.sen * (printed.sign || 1)) return null;
      rows.push(parsedRow(date.date, date.evidence, name, incoming.sen || out.sen, change > 0 ? "income" : "expense"));
    }
    results.push({ rows, balance: balance ?? 0 });
  }
  // The statement includes these zero-balance adjustments in its movement totals.
  // Only exclude them after the posted balance chain and both printed totals agree.
  return verifiedTotals && adjustmentNet === 0 && balance === closing.sen * (closing.sign || 1) && results.some(page => page.rows.length) ? results : null;
}

export function parseDanamonSavingsStatement(pages: readonly string[], month: string): PageResult[] | null {
  const first = pages[0] || "";
  if (!isDanamonSavingsStatement(first)) return null;
  const summary = first.match(/^Tabungan[ \t]*\/[ \t]*Savings[ \t]+(\S+)[ \t]+(\S+)[ \t]+(\S+)[ \t]+(\S+)[ \t]*\r?$/im);
  const details = first.search(/^Rincian\b/im);
  if (!summary || details < 0) return null;
  const [opening, printedDebit, printedCredit, closing] = summary.slice(1).map(moneyToken);
  if (!opening || !printedDebit || !printedCredit || !closing || opening.sen - printedDebit.sen + printedCredit.sen !== closing.sen) return null;
  let balance = opening.sen, debit = 0, credit = 0;
  const results: PageResult[] = [];
  for (const [index, page] of pages.entries()) {
    if (statementCurrency(page) !== "IDR") return null;
    const body = index === 0 ? page.slice(details) : page;
    const read = parseBalancePage(body, month, balance);
    if (!read && body.split("\n").some(line => leadingDate(line.trim(), month))) return null;
    if (read) {
      for (const row of read.rows) {
        if (row.direction === "income") credit += Math.round(row.exactAmount! * 100);
        else debit += Math.round(row.exactAmount! * 100);
      }
      balance = read.balance;
    }
    results.push(read ?? { rows: [], balance });
  }
  return debit === printedDebit.sen && credit === printedCredit.sen && balance === closing.sen ? results : null;
}

function parseBluPage(text: string, month: string): PageResult | null {
  const lines = text.split("\n").map((v) => v.trim());
  const summary = (label: string) => {
    const line = lines.find((v) => v.startsWith(label));
    return line ? moneyToken(line.split(/\s+/).slice(-1)[0]!)?.sen : undefined;
  };
  const opening = summary("Saldo Awal / Initial Balance"), closing = summary("Saldo Akhir / Ending Balance");
  const incoming = summary("Total Pemasukan / Total Income"), outgoing = summary("Total Pengeluaran / Total Expense");
  if ([opening, closing, incoming, outgoing].some((v) => v === undefined)) return null;
  let balance = opening!, credit = 0, debit = 0;
  const rows: ParsedRow[] = [];
  const start = lines.findIndex((v) => /Remaining Balance/.test(v));
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^Saldo Awal/.test(lines[i])) break;
    const date = leadingDate(lines[i], month);
    if (!date) continue;
    const description = [date.rest];
    let amounts: ReturnType<typeof moneyToken>[] | undefined;
    while (++i < lines.length) {
      const tokens = lines[i].replace(/^-\s+/, "-").split(/\s+/);
      if (tokens.length === 2 && tokens.every((v) => moneyToken(v))) { amounts = tokens.map(moneyToken); break; }
      if (leadingDate(lines[i], month) || /^Saldo Awal/.test(lines[i])) return null;
      description.push(lines[i]);
    }
    if (!amounts || amounts.some((v) => !v)) return null;
    const [amount, end] = amounts as NonNullable<ReturnType<typeof moneyToken>>[];
    const direction = amount.sign === -1 ? "expense" : "income";
    balance += direction === "income" ? amount.sen : -amount.sen;
    if (balance !== end.sen) return null;
    if (direction === "income") credit += amount.sen; else debit += amount.sen;
    rows.push(parsedRow(date.date, date.evidence, description.filter(Boolean).join(" "), amount.sen, direction));
  }
  return rows.length && balance === closing && credit === incoming && debit === outgoing ? { rows, balance } : null;
}

function parseSeaBankPage(text: string, month: string, carry?: number): PageResult | null {
  const lines = text.split("\n").map((v) => v.trim());
  const whole = (token: string) => /^\d+(?:\.\d{3})*$/.test(token) ? Number(token.replace(/\./g, "")) * 100 : NaN;
  const summary = lines.find((v) => /^(?:SAVINGS|TABUNGAN)\s+\d/.test(v))?.split(/\s+/).slice(1).map(whole);
  let balance = carry ?? summary?.[0];
  if (balance === undefined || !Number.isSafeInteger(balance)) return null;
  const start = lines.findIndex((v) => /^(?:DATE TRANSACTION|TANGGAL TRANSAKSI)/.test(v));
  if (start < 0) return null;
  const rows: ParsedRow[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const printed = lines[i].match(/^(\d{1,2}\s+[A-Za-z]{3})\s+(.+)$/);
    const date = printed ? leadingDate(`${printed[1]} ${month.slice(0, 4)} ${printed[2]}`, month) : null;
    if (!date) continue;
    const values = date.rest.split(/\s+/).map(whole);
    if (values.length !== 2 || values.some((v) => !Number.isSafeInteger(v))) return null;
    const [amount, end] = values;
    const direction = end - balance === amount ? "income" : balance - end === amount ? "expense" : null;
    if (!direction || !amount) return null;
    const name = lines[i - 1];
    if (!name || /IDR|DATE|TANGGAL/.test(name)) return null;
    rows.push(parsedRow(date.date, printed![1], name, amount, direction));
    balance = end;
  }
  return rows.length ? { rows, balance } : null;
}

// BRI prints separate debit and credit columns and totals on the last page.
// Prove every running balance and both printed totals before accepting any rows.
export function parseBriStatement(pages: readonly string[], reviewMonth: string): PageResult[] | null {
  const finalLines = (pages.at(-1) ?? "").split("\n").map((line) => line.trim());
  const summary = finalLines.findIndex((line) => /^(?:Opening Balance Total Debit Transaction Total Credit Transaction Closing Balance|Saldo Awal Total Transaksi Debet Total Transaksi Kredit Saldo Akhir)$/i.test(line));
  const valuesLine = finalLines.slice(summary + 1, summary + 3).find((line) => /^[-\d.,]+(?:\s+[-\d.,]+){3}$/.test(line));
  const totals = valuesLine?.split(/\s+/).map(moneyToken);
  if (summary < 0 || !totals || totals.some((value) => !value) || pages.some((text) => statementCurrency(text) !== "IDR")) return null;
  let balance = totals[0]!.sen, debit = 0, credit = 0;
  const result: PageResult[] = [];
  for (const [index, text] of pages.entries()) {
    const rows: ParsedRow[] = [];
    const lines = index === pages.length - 1 ? finalLines.slice(0, summary) : text.split("\n");
    for (const line of lines) {
      const dated = leadingDate(line.trim(), reviewMonth);
      if (!dated) continue;
      const match = dated.rest.match(/^\d{2}:\d{2}:\d{2}\s+(.+?)\s+(\S+)\s+(\S+)\s+(\S+)$/);
      if (!match) return null;
      const values = match.slice(2).map(moneyToken);
      if (values.some((value) => !value || value.sign === -1)) return null;
      const [out, incoming, closing] = values.map((value) => value!.sen);
      if ((out > 0) === (incoming > 0) || balance - out + incoming !== closing) return null;
      balance = closing;
      debit += out;
      credit += incoming;
      const direction = incoming ? "income" : "expense";
      const name = match[1].replace(/\s+\d{7}$/, "").trim().slice(0, 100);
      rows.push({ date: dated.date, dateEvidence: dated.evidence, name, cleanName: normalizeMerchant(name).slice(0, 60), paymentMethod: "", amount: Math.round((out || incoming) / 100), direction, activity: activityFor(name, direction) });
    }
    result.push({ rows, balance });
  }
  return result.some(({ rows }) => rows.length) && debit === totals[1]!.sen && credit === totals[2]!.sen && balance === totals[3]!.sen ? result : null;
}

// Jago prints a separate complete balance chain for each pocket, often across pages.
// Accept the document only when every pocket's debit/credit totals and closing agree.
export function parseJagoStatement(pages: readonly string[], month: string): PageResult[] | null {
  if (!pages.some((text) => /Monthly Statements/.test(text) && /PERSONAL POCKETS/.test(text))) return null;
  const results: PageResult[] = pages.map(() => ({ rows: [], balance: 0 }));
  type Pocket = { name: string; balance: number; debit: number; credit: number; expectedDebit?: number; expectedCredit?: number; closing?: number; currency?: string };
  let pocket: Pocket | undefined;
  let open: ParsedRow | undefined;
  let sectionCount = 0;
  const complete = () => !pocket || (pocket.debit === pocket.expectedDebit && pocket.credit === pocket.expectedCredit && pocket.balance === pocket.closing);
  for (let page = 0; page < pages.length; page++) {
    const lines = pages[page].split("\n").map((line) => line.trim());
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const heading = line.match(/^(.*?)Previous Balance\s+([\d.,]+)$/);
      if (heading) {
        if (!complete()) return null;
        const start = moneyToken(heading[2]);
        if (!start) return null;
        pocket = { name: heading[1].trim() || lines[i + 1], balance: start.sen, debit: 0, credit: 0 };
        sectionCount++; open = undefined;
        continue;
      }
      if (!pocket) continue;
      const incoming = line.match(/Total Incoming\s+([+\d.,]+)$/);
      const outgoing = line.match(/Total Outgoing\s+([-\d.,]+)$/);
      const closing = line.match(/Currency In ([A-Z]{3}) Closing Balance\s+([\d.,]+)$/);
      if (incoming) { pocket.expectedCredit = moneyToken(incoming[1])?.sen; continue; }
      if (outgoing) { pocket.expectedDebit = moneyToken(outgoing[1])?.sen; continue; }
      if (closing) { pocket.closing = moneyToken(closing[2])?.sen; pocket.currency = closing[1]; continue; }
      const dated = leadingDate(line, month);
      if (dated) {
        if (pocket.currency !== "IDR") return null;
        const values = dated.rest.match(/^(.*?)\s+([+-][\d.,]+)\s+([\d.,]+)$/);
        if (!values) return null;
        const amount = moneyToken(values[2]), end = moneyToken(values[3]);
        if (!amount || !end || !amount.sign) return null;
        const direction = amount.sign === 1 ? "income" : "expense";
        pocket.balance += amount.sign * amount.sen;
        if (pocket.balance !== end.sen) return null;
        if (direction === "income") pocket.credit += amount.sen; else pocket.debit += amount.sen;
        open = { ...parsedRow(dated.date, dated.evidence, values[1], amount.sen, direction), statementAccount: pocket.name, exactAmount: amount.sen / 100 };
        if (/Incoming Transfer|Outgoing Transfer|Pocket Money In|Movement between/i.test(values[1])) open.activity = "transfer";
        results[page].rows.push(open);
      } else if (open && !/Monthly Statements|www\.|PT Bank Jago|Indonesia Deposit|licensed|^Date & Time/i.test(line)) {
        const continuation = line.match(/^\d{2}:\d{2}\s+(.+)/)?.[1].split(/\bID#/)[0].trim();
        if (continuation) open.name = `${open.name} ${continuation}`.slice(0, 100);
        if (/Movement between Pockets|Pocket Money In/.test(line)) open.activity = "transfer";
      }
      results[page].balance = pocket.balance;
    }
  }
  return sectionCount > 0 && complete() ? results : null;
}

// GoPay's report includes purchases funded by several accounts and non-rupiah Coins.
// Require both rupiah totals and both Coins totals before trusting its text layer.
export function parseGoPayStatement(pages: readonly string[], month: string): PageResult[] | null {
  if (!/E-statement[\s\S]*Total Coins/.test(pages[0] || "")) return null;
  const header = pages[0].match(/(?:^|\n)([\d.]+)\s+([\d.]+)\s+Rp([\d.]+)\s+Rp([\d.]+)(?:\n|$)/);
  if (!header) return null;
  const expected = header.slice(1).map((value) => Number(value.replace(/\./g, "")));
  let coinIn = 0, coinOut = 0, incoming = 0, outgoing = 0;
  const results: PageResult[] = [];
  for (const text of pages) {
    const lines = text.split("\n");
    const rows: ParsedRow[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!/^\d{2}\/\d{2}\/\d{4}\s/.test(lines[i])) continue;
      const date = leadingDate(lines[i], month);
      if (!date) return null;
      const tail = date.rest.match(/\s(-?Rp[\d.]+|-?[\d.]+)$/);
      if (!tail) return null;
      const body = date.rest.slice(0, -tail[0].length);
      const reference = body.match(/\b[A-Z]?\d{14,}[A-Za-z0-9]*/);
      if (!reference || reference.index === undefined) return null;
      let name = body.slice(0, reference.index).trim();
      let funding = body.slice(reference.index + reference[0].length).trim();
      let j = i + 1;
      for (; j < lines.length && !/^\d{2}\/\d{2}\/\d{4}\s/.test(lines[j]); j++) {
        const extra = lines[j].trim();
        if (/E-statement|Tanggal Transaksi/.test(extra)) break;
        if (/^(?:Tabungan by Jago|GoPay Coins|Simpanan|Jago|xx-\d+)$/i.test(extra)) funding = extra;
        else {
          const remainder = extra.replace(/^\d{2}:\d{2}\s*/, "").replace(/\b[A-Za-z0-9]{6,}ID\b/g, "").trim();
          if (remainder && !/^\d+$/.test(remainder)) name += ` ${remainder}`;
        }
      }
      i = j - 1;
      const coins = !tail[1].includes("Rp");
      if (coins !== /GoPay Coins/i.test(funding)) return null;
      const amount = Number(tail[1].replace(/[^\d]/g, ""));
      if (!Number.isSafeInteger(amount) || amount <= 0) return null;
      const direction = tail[1].startsWith("-") ? "expense" : "income";
      if (coins) { if (direction === "income") coinIn += amount; else coinOut += amount; }
      else if (direction === "income") incoming += amount; else outgoing += amount;
      const row = parsedRow(date.date, date.evidence, name, amount * 100, direction);
      row.paymentMethod = funding;
      if (!coins && funding) row.statementAccount = funding;
      if (coins) row.activity = "reward";
      else if (/refund/i.test(name)) row.activity = "refund";
      else if (/\btop up\b/i.test(name)) row.activity = "topup";
      rows.push(row);
    }
    results.push({ rows, balance: 0 });
  }
  return coinIn === expected[0] && coinOut === expected[1] && incoming === expected[2] && outgoing === expected[3] ? results : null;
}

// Card statements reconcile debt: purchases increase it; CR payments/reversals reduce it.
export function parseBcaCardStatement(pages: readonly string[], reviewMonth: string): PageResult[] | null {
  if (!/^REKENING KARTU KREDIT/m.test(pages[0] || "")) return null;
  const printedYear = pages[0].match(/TANGGAL REKENING\s*:\s*\d{1,2}\s+[A-Z]+\s+(20\d{2})/)?.[1];
  if (!printedYear) return null;
  const month = `${printedYear}-${reviewMonth.slice(5)}`;
  const results: PageResult[] = pages.map(() => ({ rows: [], balance: 0 }));
  let label = "", account = "", balance: number | undefined, purchaseNet = 0, total = 0, sections = 0, expectedTotal: number | undefined;
  let purchaseChecked = false;
  const amountOf = (text: string) => moneyToken(text)?.sen;
  for (let p = 0; p < pages.length; p++) {
    for (const line of pages[p].split("\n").map(v=>v.trim())) {
      if (/^(?:VISA CARD|BCA (?:EVERYDAY CARD|KKI|BLIBLI TIKET))$/.test(line)) label = line;
      const opening = line.match(/^SALDO SEBELUMNYA ([\d.]+)( CR)?$/);
      if (opening) {
        if (balance !== undefined || !label) return null;
        const value = amountOf(opening[1]); if (value === undefined) return null;
        balance = opening[2] ? -value : value; account = label; purchaseNet = 0; purchaseChecked = false; sections++;
        continue;
      }
      const card = line.match(/^\d{4}-\d{2}XX-XXXX-(\d{4})\b/);
      if (card && balance !== undefined) { account = `${label} · ${card[1]}`; continue; }
      const dated = line.match(/^(\d{2}-[A-Z]{3})\s+(\d{2}-[A-Z]{3})\s+(.+?)\s+([\d.]+)( CR)?$/);
      if (dated) {
        if (balance === undefined) return null;
        const date = leadingDate(`${dated[1]}-${printedYear} x`,month), amount = amountOf(dated[4]);
        if (!date || !amount) return null;
        const direction = dated[5] ? "income" : "expense";
        const signed = direction === "expense" ? amount : -amount;
        balance += signed;
        if (!purchaseChecked) purchaseNet += signed;
        const row = { ...parsedRow(date.date, dated[1], dated[3], amount, direction), statementAccount: account };
        if (/^PEMBAYARAN/.test(dated[3])) row.activity = "card_payment";
        else if (/^TRANSFER/.test(dated[3])) row.activity = "transfer";
        else if (/^REVERSAL/.test(dated[3])) row.activity = "refund";
        if (/CICILAN|^REVERSAL|^TRANSFER|^PEMBAYARAN/.test(dated[3])) row.check = "card_statement";
        results[p].rows.push(row);
        continue;
      }
      const subtotal = line.match(/^SUBTOTAL( TRANSAKSI)? ([\d.]+)( CR)?$/);
      if (subtotal) {
        if (balance === undefined) return null;
        const value = amountOf(subtotal[2]); if (value === undefined) return null;
        const signed = subtotal[3] ? -value : value;
        if (subtotal[1]) { if (purchaseNet !== signed) return null; purchaseChecked = true; }
        else { if (!purchaseChecked || balance !== signed) return null; total += balance; balance = undefined; }
      }
      const end = line.match(/^TOTAL ([\d.]+)( CR)?$/);
      if (end) { const value = amountOf(end[1]); if (value !== undefined) expectedTotal = end[2] ? -value : value; }
    }
  }
  return sections > 0 && balance === undefined && total === expectedTotal ? results : null;
}

// BCA appends independently balanced rupiah and foreign-currency pockets.
export function parseBcaStatement(pages: readonly string[], month: string): PageResult[] | null {
  if (!/^REKENING TAHAPAN/m.test(pages[0] || "")) return null;
  const results: PageResult[] = [];
  let carry: number | undefined, debit = 0, credit = 0, debits = 0, credits = 0, completed = true;
  for (const text of pages) {
    const opening = text.match(/^\d{2}\/\d{2} SALDO AWAL ([\d,.]+)$/m);
    if (opening) {
      if (!completed) return null;
      carry = undefined; debit = 0; credit = 0; debits = 0; credits = 0; completed = false;
    }
    const currency = statementCurrency(text);
    let read = parseBalancePage(text, month, carry);
    if (!read && /TRANSAKSI TIDAK TERSEDIA/.test(text) && opening) {
      const initial = moneyToken(opening[1])?.sen;
      const close = text.match(/^SALDO AKHIR\s*:\s*([\d,.]+)$/m);
      if (initial !== undefined && close && moneyToken(close[1])?.sen === initial) read = { rows: [], balance: initial };
    }
    if (!read) return null;
    carry = read.balance;
    for (const row of read.rows) {
      const value = Math.round((row.exactAmount ?? row.amount) * 100);
      if (row.direction === "income") { credit += value; credits++; } else { debit += value; debits++; }
      row.currency = currency;
      row.statementAccount = text.match(/FASILITAS\s*:\s*(.+)/)?.[1].trim() || "BCA";
      if (currency !== "IDR") { row.statementAccount += ` · ${currency}`; row.check = "currency"; }
    }
    const cr = text.match(/^MUTASI CR\s*:\s*([\d,.]+)\s+(\d+)$/m);
    const db = text.match(/^MUTASI DB\s*:\s*([\d,.]+)\s+(\d+)$/m);
    if (cr || db) {
      if (!cr || !db || credit !== moneyToken(cr[1])?.sen || debit !== moneyToken(db[1])?.sen || credits !== Number(cr[2]) || debits !== Number(db[2])) return null;
      completed = true;
    }
    results.push(read);
  }
  return completed ? results : null;
}

export function parseSeaBankStatement(pages: readonly string[], month: string): PageResult[] | null {
  if (!/SEABANK ACCOUNT|NO\. REKENING SEABANK/i.test(pages[0] || "")) return null;
  const whole = (token: string) => Number(token.replace(/\./g,"")) * 100;
  const summary = pages[0].match(/^(?:SAVINGS|TABUNGAN)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)$/m);
  if (!summary) return null;
  const [opening, outgoing, incoming, closing] = summary.slice(1).map(whole);
  if (![opening,outgoing,incoming,closing].every(Number.isSafeInteger)) return null;
  let carry = opening, debit = 0, credit = 0;
  const results: PageResult[] = [];
  for (const page of pages) {
    const read = parseSeaBankPage(page,month,carry);
    if (!read) return null;
    for (const row of read.rows) if (row.direction === "income") credit += row.amount * 100; else debit += row.amount * 100;
    carry = read.balance; results.push(read);
  }
  return carry === closing && debit === outgoing && credit === incoming ? results : null;
}
