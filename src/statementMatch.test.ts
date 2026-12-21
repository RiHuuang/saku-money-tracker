import { compareStatementSummary } from "./statementEvidence";
import assert from "node:assert/strict";
import { test } from "node:test";
import { accountForBank, bankOfAccount, detectBank, detectScreenshotBank, mentionsAccount } from "../worker/banks.js";
import { emptyData, type Transaction } from "./domain";
import type { ImportRow } from "./importDraft";
import { suggestImportDecision } from "./importTransactions";
import { learnMerchant } from "./merchants";
import { analyzeStatement, applyVerdict, balanceMismatch, type MatchRow } from "./statementMatch";
import { applyPermataScreenDirections, dateFromStatementHeader, leadingDate, moneyToken, pageLines, parseDanamonSavingsStatement, parseStatementPage, statementCurrency, statementTotals } from "./statementLines";

const data = emptyData();
test("the real Batam BNI scanned header identifies its bank without transfer mentions", () => {
  assert.equal(detectBank("BNI - Rekening Koran, Januari - Desember 2024\nTRANS\n31 Jan"), "bni");
  assert.equal(detectBank("Transfer ke BNI"), "");
});
test("printed full bank names do not require a legal-company prefix", () => {
  for (const [name, bank] of [["Bank Syariah Indonesia", "bsi"], ["Bank Mandiri", "mandiri"], ["Bank Negara Indonesia", "bni"]]) {
    for (const prefix of ["", "PT ", "PT. "]) assert.equal(detectBank(`${prefix}${name} - Rekening Koran, Juni 2025`), bank);
  }
  assert.equal(detectBank("Transfer ke BSI"), "");
  assert.equal(detectBank("Transfer ke Bank Syariah Indonesia"), "");
  assert.equal(detectBank("Bank Mandiri"), "");
});
test("BNI abbreviated dates use only an explicit printed single-year period", () => {
  const header = "BNI - Rekening Koran, Januari - Desember 2024\nTRANS\n31 Jan";
  assert.equal(dateFromStatementHeader("31 Jan", header, "bni"), "2024-01-31");
  assert.equal(dateFromStatementHeader("29 Feb", header, "bni"), "2024-02-29");
  assert.equal(dateFromStatementHeader("29/02", header, "bni"), "2024-02-29");
  assert.equal(dateFromStatementHeader("31 Dec", header, "bni"), "2024-12-31");
  for (const evidence of ["31 Feb", "PEND", "Kemarin", "31 Jan 2024", "31 Jan 2025"]) assert.equal(dateFromStatementHeader(evidence, header, "bni"), "");
  for (const unproven of ["BNI 2024", header.replace("2024", "2025"), header + "\nPrinted 2026", header.replace("Januari", "Desember").replace("Desember 2024", "Januari 2024")]) assert.equal(dateFromStatementHeader("29 Feb", unproven, "bni"), "");
  assert.equal(dateFromStatementHeader("31 Jan", header.replace("Januari", "Maret"), "bni"), "");
  assert.equal(dateFromStatementHeader("31 Jan", header, "bca"), "");
});
test("real wallet screenshot issuer cues distinguish the app from a counterparty", () => {
  assert.equal(detectScreenshotBank("( Riwayat Transaksi\nSemua Tanggal v Semua v\nSemua Berhasil Sedang Dipr.. Gagal\nJuli 2024\nHome Finance QRIS History Me"), "shopeepay");
  assert.equal(detectScreenshotBank("OVO\nHome Deals Finan.. Wallet History\n07 MEI 2018"), "ovo");
  assert.equal(detectScreenshotBank("Detail Transaksi\nIndihome Sukses\nDetail Transaksi\nNominal\nBiaya Admin\nTotal\nMetode Pembayaran\nLinkAja\nLinkAja RECEIPT. pdf Buka"), "linkaja");
  assert.equal(detectScreenshotBank("Riwayat Transaksi\nShopeeFood\nPembayaran"), "");
  assert.equal(detectScreenshotBank("Detail Transaksi\nMetode Pembayaran\nLinkAja"), "");
  assert.equal(detectScreenshotBank("Bank statement\nTransfer to OVO\nPayment"), "");
  assert.equal(detectScreenshotBank("E Mutasi Rekening\nTipe Rekening PERMATA ME\nSaldo\n24/02/2019\nIDR 1.000.000,00"), "permata");
  assert.equal(detectScreenshotBank("Mutasi Rekening\nTransfer to PERMATA ME\nSaldo"), "");
});
test("real Permata screen locally corrects the two misread red amounts and flags the disagreement", () => {
  const text = "E Mutasi Rekening\nTipe Rekening PERMATA ME\nSaldo\n24/02/2019\nIDR 1.000.000,00\n25/02/2019\nIDR 500.000,00";
  const colors = [
    { rowIndex: 4, text: "IDR 1.000.000,00", direction: "expense" as const },
    { rowIndex: 6, text: "IDR 500.000,00", direction: "expense" as const },
  ];
  const rows = [
    { date: "2019-02-24", amount: 1000000, direction: "income" as ImportRow["direction"], activity: "income" as ImportRow["activity"] },
    { date: "2019-02-25", amount: 500000, direction: "income" as ImportRow["direction"], activity: "income" as ImportRow["activity"] },
  ];
  const corrected = applyPermataScreenDirections(rows, text, colors, "2019-02");
  assert.deepEqual(corrected.map((row) => row.direction), ["expense", "expense"]);
  assert.deepEqual(corrected.map((row) => row.activity), ["unknown", "unknown"]);
  assert.deepEqual(applyPermataScreenDirections([rows[0], rows[0]], text, colors, "2019-02"), [rows[0], rows[0]]);
  assert.deepEqual(applyPermataScreenDirections(rows, text.replace("24/02/2019", "24/02"), colors, "2019-02")[0], rows[0]);
});
data.name = "Rina Wulandari";
data.accounts = ["BCA", "Jago", "Cash", "DANA"];
const tx = (patch: Partial<Transaction>): Transaction => ({ id: "t1", name: "Coffee", amount: 50_000, type: "expense", date: "2026-10-10", pocketId: "", account: "BCA", note: "", ...patch });
const row = (patch: Partial<MatchRow>): MatchRow => ({ id: "r1", sourceId: "bca-pdf", account: "BCA", date: "2026-10-10", amount: 50_000, direction: "expense", name: "TRSF E-BANKING DB", cleanName: "", activity: "purchase", ...patch });
const verdict = (analysis: ReturnType<typeof analyzeStatement>, id: string) => analysis.verdicts.get(id);

test("banks: statements, accounts and descriptions resolve to the right bank", () => {
  assert.equal(detectBank("PT BANK CENTRAL ASIA Tbk\nREKENING TAHAPAN"), "bca");
  assert.equal(detectBank("REKENING KARTU KREDIT\nSISA KREDIT\nPT BANK CENTRAL ASIA TBK"), "bca");
  assert.equal(detectBank("PT BANK CENTRAL ASIA TBK\nREKENING KORAN KPR\nSISA KREDIT"), "");
  assert.equal(detectBank("blu by BCA Digital\nRiwayat transaksi BCA"), "blu", "blu prints BCA too, and is checked first");
  assert.equal(detectBank("PT Bank Jago Tbk\nTransfer ke BCA"), "jago", "the header decides, not a transfer line");
  assert.equal(detectBank("PT Bank SeaBank Indonesia"), "seabank");
  assert.equal(detectBank("Riwayat transaksi GoPay"), "gopay");
  assert.equal(detectBank("E-statement Halaman 1 dari 3 Periode transaksi\nTotal Coins didapatkan Total Coins dipakai\nTabungan by Jago\nGoPay Tabungan top up"), "gopay", "funding bank does not replace the wallet statement identity");
  assert.equal(detectBank("REKENING TAHAPAN XPRESI\nTransfer BANK JAGO"), "bca", "the BCA title identifies a statement without a text logo");
  assert.equal(detectBank("bluAccount\nDana masuk BANK JAGO\nBCA Digital"), "blu", "blu's header wins over a transfer bank");
  assert.equal(detectBank("PT Espay Debit Indonesia Koe"), "dana");
  assert.equal(detectBank("Bank Mandiri rekening koran"), "", "a bank's name alone, as in a transfer line, names no statement");
  assert.equal(detectBank("PT Bank Danamon Indonesia Tbk\nTransfer ke DANA riwayat"), "danamon");
  assert.equal(bankOfAccount("Mandiri Syariah"), "bsi", "BSI is checked before Mandiri");
  assert.equal(bankOfAccount("Livin Mandiri"), "mandiri");
  assert.equal(bankOfAccount("OVO Nabung"), "superbank", "OVO Nabung is a Superbank account");
  assert.equal(bankOfAccount("OVO"), "ovo");
  assert.equal(bankOfAccount("Danamon"), "danamon", "not the DANA wallet");
  assert.equal(bankOfAccount("BCA Utama"), "bca");
  assert.equal(bankOfAccount("blu BCA"), "blu");
  assert.equal(bankOfAccount("Dana Darurat"), "", "an emergency fund is not the DANA wallet");
  assert.equal(bankOfAccount("DANA"), "dana");
  assert.equal(accountForBank(["BCA", "BCA Bisnis"], "bca"), "", "two BCA accounts: the user picks");
  assert.equal(accountForBank(["BCA", "Jago"], "jago"), "Jago");
  assert.ok(mentionsAccount("TRSF E-BANKING DB BANK JAGO RINA", "Jago"));
  assert.ok(mentionsAccount("Transfer from Bank Artos", "Jago"), "Jago's former name");
  assert.ok(!mentionsAccount("ALFAMART", "Jago"));
});

test("an entry the user logged under another name links without asking, and teaches the alias", () => {
  const ledger = [tx({ id: "bebe", name: "trf to ci bebe", amount: 150_000, date: "2026-10-11" })];
  const rows = [row({ id: "s1", amount: 150_000, date: "2026-10-12", name: "TRSF E-BANKING DB 1210/FTSCY/WS95051 BERNADETTA SUSANTI", cleanName: "Transfer ke Bernadetta Susanti" })];
  const analysis = analyzeStatement(rows, { ...data, transactions: ledger });
  const result = verdict(analysis, "s1");
  assert.equal(result?.kind, "linked");
  assert.ok(result?.kind === "linked" && result.auto && result.transactionId === "bebe");
  assert.deepEqual(result?.kind === "linked" && result.alias, { from: "Transfer ke Bernadetta Susanti", to: "trf to ci bebe" });
  assert.equal(analysis.onlyInSaku.length, 0);
  // Next month the alias makes the name agree, so it wins even against an equal-value rival.
  const merchantRules = learnMerchant(data, rows[0].name, { name: "trf to ci bebe", pocketId: "" });
  const next = analyzeStatement([
    row({ id: "a", amount: 150_000, date: "2026-11-12", name: rows[0].name }),
    row({ id: "b", amount: 150_000, date: "2026-11-12", name: "TRSF E-BANKING DB 1211/FTSCY/WS1 YOGA" }),
  ], { ...data, merchantRules, transactions: [tx({ id: "bebe2", name: "trf to ci bebe", amount: 150_000, date: "2026-11-12" })] });
  assert.ok(next.verdicts.get("a")?.kind === "linked", "the alias decides between two equal amounts");
  assert.equal(next.verdicts.get("b")?.kind, "new");
});

test("two equal amounts on the same day never link silently", () => {
  const rows = [row({ id: "a", name: "TRSF DB YOGA" }), row({ id: "b", name: "TRSF DB DIMAS" })];
  const analysis = analyzeStatement(rows, { ...data, transactions: [tx({ id: "one", name: "lunch money" })] });
  assert.deepEqual([verdict(analysis, "a")?.kind, verdict(analysis, "b")?.kind], ["look", "look"]);
  assert.deepEqual(verdict(analysis, "a")?.kind === "look" && verdict(analysis, "a"), { kind: "look", reason: "ambiguous", candidates: ["one"] });
  // One statement row, two equal ledger entries: also the user's call.
  const other = analyzeStatement([row({ id: "a" })], { ...data, transactions: [tx({ id: "x", name: "Lunch" }), tx({ id: "y", name: "Snack", date: "2026-10-11" })] });
  assert.equal(verdict(other, "a")?.kind, "look");
  // A name signal settles it.
  const named = analyzeStatement([row({ id: "a", name: "QRIS KOPI KENANGAN", cleanName: "Kopi Kenangan" })], { ...data, transactions: [tx({ id: "x", name: "Kopi Kenangan" }), tx({ id: "y", name: "Snack" })] });
  assert.ok(verdict(named, "a")?.kind === "linked" && (verdict(named, "a") as { transactionId: string }).transactionId === "x");
});

test("the user's picks win: a chosen entry links, 'it's new' and unlink stay new", () => {
  const ledger = [tx({ id: "x" }), tx({ id: "y", date: "2026-10-11" })];
  assert.ok(verdict(analyzeStatement([row({ id: "a", matchId: "y" })], { ...data, transactions: ledger }), "a")?.kind === "linked");
  assert.equal(verdict(analyzeStatement([row({ id: "a", confirmedSeparate: true })], { ...data, transactions: ledger }), "a")?.kind, "new");
  assert.equal(verdict(analyzeStatement([row({ id: "a", unlinked: true })], { ...data, transactions: [tx({ id: "x" })] }), "a")?.kind, "new");
});

test("dates more than two days apart, other directions and the draft's own rows are not matches", () => {
  const ledger = [tx({ id: "far", date: "2026-10-13" }), tx({ id: "in", type: "income" }), tx({ id: "mine" })];
  const analysis = analyzeStatement([row({ id: "a" })], { ...data, transactions: ledger }, { draftIds: new Set(["mine"]) });
  assert.equal(verdict(analysis, "a")?.kind, "new");
});

test("a BCA → Jago move pairs into one transfer across two statements", () => {
  const rows = [
    row({ id: "out", amount: 500_000, date: "2026-10-05", name: "TRSF E-BANKING DB 0510/FTSCY/WS1 RINA WULANDARI BANK JAGO" }),
    row({ id: "in", sourceId: "jago-pdf", account: "Jago", amount: 500_000, date: "2026-10-06", direction: "income", name: "Transfer masuk dari RINA WULANDARI BCA", activity: "income" }),
    row({ id: "lunch", amount: 45_000, name: "QRIS WARTEG" }),
  ];
  const analysis = analyzeStatement(rows, { ...data, transactions: [] });
  assert.deepEqual(verdict(analysis, "out"), { kind: "transfer", counterparty: "Jago", partnerRowId: "in" });
  assert.deepEqual(verdict(analysis, "in"), { kind: "transfer", counterparty: "BCA", partnerRowId: "out" });
  assert.equal(verdict(analysis, "lunch")?.kind, "new");
  const applied = applyVerdict({ ...rows[0], page: 1, decision: "later", pocketId: "" } as ImportRow, verdict(analysis, "out"));
  assert.equal(applied.activity, "transfer");
  assert.equal(applied.counterparty, "Jago");
  assert.equal(applied.decision, "ready");
});

test("a transfer already logged as two legs links both statement rows instead of pairing them again", () => {
  const legs = [tx({ id: "leg-out", transferId: "tr", kind: "account_transfer", amount: 500_000, date: "2026-10-05", name: "Transfer to Jago" }), tx({ id: "leg-in", transferId: "tr", kind: "account_transfer", type: "income", account: "Jago", amount: 500_000, date: "2026-10-05", name: "Transfer from BCA" })];
  const rows = [row({ id: "out", amount: 500_000, date: "2026-10-05" }), row({ id: "in", account: "Jago", direction: "income", amount: 500_000, date: "2026-10-05", activity: "income" })];
  const analysis = analyzeStatement(rows, { ...data, transactions: legs });
  assert.ok(verdict(analysis, "out")?.kind === "linked" && verdict(analysis, "in")?.kind === "linked");
});

test("two equally good transfer partners go to the user", () => {
  const rows = [
    row({ id: "out", amount: 100_000 }),
    row({ id: "in1", account: "Jago", direction: "income", amount: 100_000, activity: "income" }),
    row({ id: "in2", account: "DANA", direction: "income", amount: 100_000, activity: "income" }),
  ];
  const analysis = analyzeStatement(rows, { ...data, transactions: [] });
  const out = verdict(analysis, "out");
  assert.equal(out?.kind, "look");
  assert.deepEqual(out?.kind === "look" && out.partnerRowIds?.sort(), ["in1", "in2"]);
  assert.equal(verdict(analyzeStatement(rows.map((item) => item.id === "out" ? { ...item, pairRowId: "in2" } : item), { ...data, transactions: [] }), "out")?.kind, "transfer");
  assert.notEqual(verdict(analyzeStatement(rows.map((item) => item.id === "out" ? { ...item, unpaired: true } : item), { ...data, transactions: [] }), "out")?.kind, "transfer");
});

test("a move to an account whose statement isn't here becomes a one-sided transfer", () => {
  const analysis = analyzeStatement([row({ id: "top", amount: 200_000, name: "TRSF E-BANKING DB /DANA - - 0812", activity: "topup" })], { ...data, transactions: [] });
  assert.deepEqual(verdict(analysis, "top"), { kind: "transfer", counterparty: "DANA" });
});

test("the same value logged under another account asks to move it", () => {
  const analysis = analyzeStatement([row({ id: "a" })], { ...data, transactions: [tx({ id: "cash", account: "Cash" })] });
  assert.deepEqual(verdict(analysis, "a"), { kind: "look", reason: "other_account", candidates: ["cash"] });
});

test("Only in Saku covers the statement's own dates on the checked accounts", () => {
  const ledger = [tx({ id: "inside", date: "2026-10-08", amount: 12_000 }), tx({ id: "before", date: "2026-09-20" }), tx({ id: "cash", account: "Cash", date: "2026-10-09" })];
  const rows = [row({ id: "a", date: "2026-10-01" }), row({ id: "b", date: "2026-10-15", amount: 9_000 })];
  assert.deepEqual(analyzeStatement(rows, { ...data, transactions: ledger }).onlyInSaku.map((item) => item.id), ["inside"]);
});

test("a source that may be misread sends its new rows for a look, until the user decides", () => {
  const flagged = new Set(["bca-pdf"]);
  assert.deepEqual(verdict(analyzeStatement([row({ id: "a" })], { ...data, transactions: [] }, { flagged }), "a"), { kind: "look", reason: "check", candidates: [] });
  assert.equal(verdict(analyzeStatement([row({ id: "a", userDecided: true })], { ...data, transactions: [] }, { flagged }), "a")?.kind, "new");
  // Links still work: they need the amount to agree exactly anyway.
  assert.equal(verdict(analyzeStatement([row({ id: "a" })], { ...data, transactions: [tx({ id: "x" })] }, { flagged }), "a")?.kind, "linked");
});

test("balance check: opening plus rows must reach the closing balance", () => {
  const rows = [{ amount: 100, direction: "income" as const, activity: "income" as const }, { amount: 30, direction: "expense" as const, activity: "purchase" as const }, { amount: 999, direction: "expense" as const, activity: "pending" as const }];
  assert.equal(balanceMismatch(rows, { opening: 1000, closing: 1070 }), false);
  assert.equal(balanceMismatch(rows, { opening: 1000, closing: 1250 }), true);
  assert.equal(balanceMismatch(rows, { opening: 1000 }), false, "no closing balance printed: nothing to check");
});

test("money tokens: grouped or decimal amounts only", () => {
  assert.deepEqual(moneyToken("1,234,567.89"), { sen: 123456789, sign: 0 });
  assert.deepEqual(moneyToken("1.234.567,00"), { sen: 123456700, sign: 0 });
  assert.deepEqual(moneyToken("Rp50.000"), { sen: 5000000, sign: 0 });
  assert.deepEqual(moneyToken("-25.000"), { sen: 2500000, sign: -1 });
  assert.equal(moneyToken("0000"), null, "branch codes are not money");
  assert.equal(moneyToken("WS95051"), null);
  assert.equal(moneyToken("2026"), null);
});

const bcaPage = `PT BANK CENTRAL ASIA Tbk
REKENING TAHAPAN
PERIODE : OKTOBER 2026
TANGGAL KETERANGAN CBG MUTASI SALDO
01/10 SALDO AWAL 2,000,000.00
02/10 TRSF E-BANKING DB 0210/FTSCY/WS95051 500,000.00 DB 1,500,000.00
RINA WULANDARI
03/10 TRANSAKSI DEBIT TGL: 0310 QR 008 45,500.00 DB
WARTEG BAHARI
03/10 TRSF E-BANKING CR 0310/FTSCY/WS95052 1,250,000.00 2,704,500.00
PT MAJU JAYA
SALDO AKHIR 2,704,500.00
Bersambung ke halaman berikut`;

test("a text statement whose running balance proves every row is read without AI", () => {
  const result = parseStatementPage(bcaPage, "2026-10");
  assert.ok(result);
  assert.deepEqual(result.rows.map((item) => [item.date, item.amount, item.direction]), [["2026-10-02", 500_000, "expense"], ["2026-10-03", 45_500, "expense"], ["2026-10-03", 1_250_000, "income"]]);
  assert.equal(result.rows[0].cleanName, "Rina Wulandari");
  assert.match(result.rows[1].name, /WARTEG BAHARI/);
  assert.equal(result.balance, 270_450_000);
  assert.deepEqual(statementTotals(bcaPage), { opening: 2_000_000, closing: 2_704_500 });
});

test("statement totals use the labeled Maybank balance instead of the adjacent summary field", () => {
  const savings = "SALDO AWAL : 0,00 SALDO RATA RATA : 6.774,90\nSALDO AKHIR : 1,00";
  const giro = "SALDO AWAL : 2,000,000.00 SALDO RATA RATA : 170,809,179.00\nSALDO AKHIR : 138,699,560.00";
  assert.deepEqual(statementTotals(savings), { opening: 0, closing: 1 });
  assert.deepEqual(statementTotals(giro), { opening: 2_000_000, closing: 138_699_560 });
});

test("Danamon's previous-month balance anchors rows with transaction and value dates", () => {
  const page = [
    "SALDO BULAN LALU 301,358.49",
    "01/03 01/03 Transfer 130,000.00 171,358.49",
    "01/03 01/03 Transfer 20,000.00 151,358.49",
    "01/03 01/03 BERS TRF FEE 7,500.00 143,858.49",
  ].join("\n");
  const result = parseStatementPage(page, "2021-03");
  assert.deepEqual(result?.rows.map(({ date, amount, direction }) => [date, amount, direction]), [
    ["2021-03-01", 130_000, "expense"],
    ["2021-03-01", 20_000, "expense"],
    ["2021-03-01", 7_500, "expense"],
  ]);
  assert.equal(result?.balance, 14_385_849);
  assert.equal(statementTotals(page).opening, 301_358);
  assert.equal(parseStatementPage(page.replace("151,358.49", "151,359.49"), "2021-03"), null);
});

test("OCBC's bilingual summary repeats the document opening and proves the final balance", () => {
  const page = [
    "31/03 31/03 Biaya Adm 3,000.00 D 162,612.41",
    "Saldo Awal / Previous Balance : 37,399.41",
    "Saldo Akhir / Current Balance : 162,612.41",
  ].join("\n");
  const carry = 16_561_241;
  const result = parseStatementPage(page, "2024-03", carry);
  assert.equal(result?.rows[0]?.direction, "expense");
  assert.equal(result?.balance, 16_261_241);
  assert.equal(parseStatementPage(page.replace("Current Balance : 162,612.41", "Current Balance : 162,611.41"), "2024-03", carry), null);
});

test("Superbank Celengan funding stays in transfer review on both sides", () => {
  const main = "Saldo awal 500.000,00\n31 Dec Pengisian Celengan 10.000,00 490.000,00";
  const pocket = "Saldo awal 0,00\n31 Dec Pengisian Celengan 10.000,00 10.000,00";
  const outgoing = parseStatementPage(main, "2024-12")?.rows[0];
  const incoming = parseStatementPage(pocket, "2024-12")?.rows[0];
  assert.ok(outgoing && incoming);
  assert.deepEqual([outgoing.direction, incoming.direction], ["expense", "income"]);
  for (const row of [outgoing, incoming]) {
    assert.equal(row.activity, "transfer");
    assert.equal(suggestImportDecision(row, "2024-12"), "later");
  }
});

test("Permata uses the printed statement year and refuses dates outside its period", () => {
  // January 2026 public statement excerpt with descriptions and identifiers removed.
  const page = `PermataBank
Periode Laporan 01 JANUARI 2026 - 31 JANUARI 2026
Mata Uang IDR
SALDO AWAL 101.486,00
01/01 01/01 Mutasi 103,00 101.589,00
01/01 01/01 PB Dari Ke 250.000,00 351.589,00
01/01 01/01 Biaya adm 7.500,00 344.089,00
02/01 02/01 Mutasi 170.070,00 514.159,00`;
  assert.deepEqual(parseStatementPage(page, "2026-12")?.rows.map(row => row.date), [
    "2026-01-01", "2026-01-01", "2026-01-01", "2026-01-02",
  ]);
  assert.equal(parseStatementPage(page.replace("31 JANUARI", "01 JANUARI"), "2026-12"), null);
  const foreignCurrency = page.replace("Mata Uang IDR", "Mata Uang USD");
  assert.equal(statementCurrency(foreignCurrency), "USD");
  assert.equal(parseStatementPage(foreignCurrency, "2026-12"), null);
});

test("Danamon's savings summary proves continuation pages against both movement totals", () => {
  // First two transactions from the June 2025 public preview, with a subtotal of those rows.
  const first = `Cabang Danamon
Indonesian Rupiah (IDR)
Tabungan/Savings 440.783,29 -210.000,00 525.000,00 755.783,29
Rincian
02 Jun 2025 BERS TRF -210.000,00 230.783,29`;
  const second = "03 Jun 2025 BIFAST 525.000,00 755.783,29";
  const result = parseDanamonSavingsStatement([first, second], "2026-12");
  assert.equal(detectBank(first), "danamon");
  assert.deepEqual(result?.map(page => page.rows.map(row => [row.date, row.amount, row.direction])), [
    [["2025-06-02", 210_000, "expense"]], [["2025-06-03", 525_000, "income"]],
  ]);
  assert.equal(parseDanamonSavingsStatement([first], "2026-12"), null);
  assert.equal(parseDanamonSavingsStatement([first, second.replace("755.783,29", "755.783,30")], "2026-12"), null);
});

test("Maybank savings proves its March 2021 rows and separately counted administration fee", () => {
  const page = `MATA UANG : IDR
TANGGAL REKENING : 31/03/2021
RINGKASAN REKENING MAYBANK TABUNGAN IB
SALDO AWAL : 0,00 SALDO RATA RATA : 6.774,90
TOTAL/JUMLAH TRANS. KREDIT : 2 / 10.001,00
TOTAL/JUMLAH TRANS. DEBIT : 0 / 0,00
BIAYA ADMINISTRASI : 10.000,00
SALDO AKHIR : 1,00
TRANSAKSI REKENING MAYBANK TABUNGAN IB
TGL. KODE KETERANGAN DEBIT KREDIT SALDO
10/03 1270 REWARD AKTVS REWARD PENGAKTIFAN REKENING 1,00 1,00
10/03 1062 PB ATM/IVR 10.000,00 10.001,00
31/03 GT01 BIAYA ADM. 10.000,00 1,00`;
  assert.deepEqual(parseStatementPage(page, "2026-03")?.rows.map(({ date, amount, direction }) => [date, amount, direction]), [
    ["2021-03-10", 1, "income"], ["2021-03-10", 10_000, "income"], ["2021-03-31", 10_000, "expense"],
  ]);
  assert.equal(parseStatementPage(page.replace("KREDIT : 2", "KREDIT : 1"), "2021-03"), null);
  const ringgit = page.replace("MATA UANG : IDR", "MATA UANG : RM");
  assert.equal(statementCurrency(ringgit), "MYR");
  assert.equal(parseStatementPage(ringgit, "2021-03"), null);
  assert.equal(detectBank("MAYBANK TABUNGAN U/U IB.\nRINGKASAN REKENING GIRO"), "maybank");
});

test("Jenius keeps the savings account and validates its signed movements and each printed balance", () => {
  // January 2026 public statement excerpt with account identifiers removed.
  const page = `E-STATEMENT Januari 2026
e-Card Nomor Kartu Transaksi Masuk: 0
Aktif Sejak 06 November 2023 Transaksi Keluar: 0
SALDO SEBELUMNYA 0
SALDO AKHIR 0
Cash Cow Transaksi Masuk: +21
Aktif Sejak 26 Oktober 2025 Transaksi Keluar: -4
SALDO SEBELUMNYA 4.031
24 Jan 2026 05 Bunga +21 4.052
24 Jan 2026 13 Pajak -4 4.048
SALDO AKHIR 4.048
PT Bank SMBC Indonesia Tbk`;
  const result = parseStatementPage(page, "2026-01");
  assert.equal(result?.balance, 404800);
  assert.deepEqual(result?.rows.map(({ date, amount, activity, statementAccount }) => [date, amount, activity, statementAccount]), [
    ["2026-01-24", 21, "interest", "Cash Cow"],
    ["2026-01-24", 4, "fee", "Cash Cow"],
  ]);
  assert.equal(parseStatementPage(page.replace("4.052", "4.053"), "2026-01"), null);
  assert.equal(parseStatementPage(page.replace("Keluar: -4", "Keluar: -5"), "2026-01"), null);
});

test("Superbank Celengan closure proves the batch final balance and both printed totals", () => {
  const page = [
    "PT Super Bank Indonesia",
    "Tanggal Deskripsi Uang Keluar Uang Masuk Saldo",
    ...Array.from({ length: 8 }, (_, index) =>
      `${index + 2} Nov Pengisian Celengan +Rp50.000,00 Rp${(index + 2) * 50}.000,00`),
    "10 Nov Bunga Didapat +Rp643,84 Rp0,00",
    "10 Nov Pajak atas Bunga -Rp41,10 Rp0,00",
    "10 Nov Penarikan ke Tabungan Utama -Rp450.602,74 Rp0,00",
    "-Rp450.643,84 +Rp400.643,84 Rp0,00",
  ].join("\n");
  const result = parseStatementPage(page, "2025-11");
  assert.equal(result?.rows.length, 11);
  assert.equal(result?.balance, 0);
  assert.ok(result.rows.every((row) => row.statementAccount === "Celengan"));
  assert.deepEqual(result.rows.slice(-3).map((row) => [row.exactAmount, row.activity]), [
    [643.84, "interest"], [41.10, "fee"], [450_602.74, "transfer"],
  ]);
  assert.equal(parseStatementPage(page.replace("450.643,84", "450.644,84"), "2025-11"), null);
  assert.equal(parseStatementPage(page.replace("Penarikan ke Tabungan Utama", "Transfer"), "2025-11"), null);
});

test("one wrong digit anywhere sends the whole page to AI", () => {
  assert.equal(parseStatementPage(bcaPage.replace("45,500.00", "54,500.00"), "2026-10"), null);
  assert.equal(parseStatementPage(bcaPage.replace("01/10 SALDO AWAL 2,000,000.00\n", ""), "2026-10"), null, "no opening balance: nothing to prove against");
  assert.equal(parseStatementPage(bcaPage.replace("SALDO AKHIR 2,704,500.00\n", "").replace(" 2,704,500.00", ""), "2026-10"), null, "the last rows must be covered by a printed balance");
});

test("pages continue the proof from the balance the previous page ended on", () => {
  const second = `03/11 BIAYA ADM 10,000.00 DB 1,990,000.00\n04/11 BUNGA 1.234,56 1.991.234,56`;
  const result = parseStatementPage(second, "2026-11", 200_000_000);
  assert.ok(result);
  assert.deepEqual(result.rows.map((item) => [item.activity, item.amount]), [["fee", 10_000], ["interest", 1_235]]);
  assert.equal(parseStatementPage(second, "2026-11"), null, "without a carried balance the first row can't be proven");
  assert.equal(parseStatementPage("15/12 SALDO AWAL 100.000,00\n31/12 TRANSFER 50.000,00 DB 50.000,00", "2027-01")?.rows[0].date, "2026-12-31", "December rows in a January check");
});

test("synthetic statements for every bank: detected, and proven locally wherever a running balance is printed", async () => {
  const { readFileSync } = await import("node:fs");
  for (const bank of ["bca", "jago", "seabank", "blu", "gopay", "dana", "mandiri", "bni", "bsi", "cimb", "permata", "ocbc", "maybank", "danamon", "btn", "superbank", "linkaja"]) {
    const fixture = JSON.parse(readFileSync(`scripts/fixtures/statements/${bank}.json`, "utf8"));
    assert.equal(detectBank(fixture.text), fixture.bank, `${bank}: detected`);
    const parsed = parseStatementPage(fixture.text, fixture.month);
    if (fixture.rows === null) { assert.equal(parsed, null, `${bank}: no balance column, so AI reads it`); continue; }
    assert.ok(parsed, `${bank}: proven without AI`);
    assert.deepEqual(parsed.rows.map((item) => [item.date, item.amount, item.direction]), fixture.rows, `${bank}: rows`);
    assert.equal(balanceMismatch(parsed.rows, statementTotals(fixture.text)), false, `${bank}: balance adds up`);
  }
});

test("text layer: a diagonal watermark is dropped, and one row stays one line across the old 4-pt grid", () => {
  const piece = (str: string, x: number, y: number, rotated = false) => ({ str, width: str.length * 4, transform: rotated ? [7, 7, -7, 7, x, y] : [10, 0, 0, 10, x, y] });
  // 98.1 and 97.9 used to round into different 4-pt buckets and split the row.
  assert.deepEqual(pageLines([piece("SALDO", 300, 98.1), piece("02/10 TRANSFER", 10, 97.9), piece("50,000.00", 200, 98.1), piece("BRI", 150, 98, true), piece("BUDI", 10, 86)]),
    ["02/10 TRANSFER 50,000.00 SALDO", "BUDI"]);
});

test("text layer: row numbers, ISO dates, trailing-minus debits and loan statements", () => {
  assert.equal(leadingDate("1 01 Okt 2026 Transfer -250.000,00 4.750.000,00", "2026-10")?.date, "2026-10-01", "a row number is not the day");
  assert.equal(leadingDate("12 2026-10-03 09:12:44 FT1 Transfer", "2026-10")?.date, "2026-10-03");
  assert.equal(leadingDate("2026-10-03 Transfer", "2026-10")?.evidence, "2026-10-03");
  assert.equal(leadingDate("24 OCT Bunga 1,234.56", "2026-10")?.date, "2026-10-24", "a day before a month name stays the day");
  assert.equal(leadingDate("02/10 TRSF E-BANKING DB", "2026-10")?.date, "2026-10-02");
  assert.equal(leadingDate("03/10 2061 TRANSFER KE ARIF", "2026-10")?.date, "2026-10-03", "a transaction code after the date is not its year");
  assert.equal(leadingDate("1 05/10 TRANSFER", "2026-10")?.date, "2026-10-05");
  assert.equal(leadingDate("15 10 TRANSFER", "2026-10")?.date, "2026-10-15", "day and month with only a space stay a date");
  assert.deepEqual(moneyToken("303,201.91-"), { sen: 30_320_191, sign: -1 });
  const legacy = "PT Bank Syariah Indonesia Tbk\nSaldo Awal 2,000,000.00\n02/10/2026 02/10/2026 REF1 TRANSFER KE TOKO MAJU D 303,201.91- 1,696,798.09\nSaldo Akhir 1,696,798.09";
  assert.deepEqual(parseStatementPage(legacy, "2026-10")?.rows.map((row) => [row.amount, row.direction]), [[303_202, "expense"]]);
  assert.equal(detectBank("PT Bank Tabungan Negara (Persero) Tbk\nSALINAN REKENING KORAN KPR\nSisa Kredit 250,000,000.00"), "", "a mortgage is debt, not cash");
});

test("equal amounts with no sign of a transfer are asked about, never paired", () => {
  const rows = [row({ id: "out", amount: 150_000 }), row({ id: "in", account: "Jago", direction: "income", amount: 150_000, activity: "income" })];
  const out = verdict(analyzeStatement(rows, { ...data, transactions: [] }), "out");
  assert.equal(out?.kind, "look");
});

test("balance check allows half a rupiah of rounding per row, no more", () => {
  const rows = Array.from({ length: 40 }, () => ({ amount: 100, direction: "income" as const, activity: "income" as const }));
  assert.equal(balanceMismatch(rows, { opening: 0, closing: 4015 }), false, "15 off over 40 rounded rows is rounding");
  assert.equal(balanceMismatch(rows, { opening: 0, closing: 4025 }), true, "25 off is a misread");
});

test("a person's name next to a bank is not a move between your own accounts", () => {
  const stranger = row({ id: "in", account: "Jago", direction: "income", activity: "income", amount: 500_000, name: "Transfer masuk dari RINA WULANDARI BCA" });
  const alone = analyzeStatement([stranger], { ...data, name: "Budi Santoso", accounts: ["BCA", "Jago"], transactions: [] });
  assert.equal(verdict(alone, "in")?.kind, "new", "BCA here is only the sender's bank");
  const mine = analyzeStatement([{ ...stranger, name: "Transfer masuk dari BCA Utama" }], { ...data, name: "Budi Santoso", accounts: ["BCA Utama", "Jago"], transactions: [] });
  assert.equal(verdict(mine, "in")?.kind, "transfer", "naming the account itself still counts");
});

test("BRI separate columns require every running balance and both transaction totals", () => {
  const statement = `LAPORAN TRANSAKSI FINANSIAL
Nama Produk : Britama Digital
08/10/26 15:04:00 Incoming 1234567 0.00 100,000.00 100,000.00
08/10/26 15:08:04 Top Up DANA via BRImo 1234567 20,000.00 0.00 80,000.00
Opening Balance Total Debit Transaction Total Credit Transaction Closing Balance
0.00 20,000.00 100,000.00 80,000.00`;
  assert.equal(detectBank(statement), "bri");
  const read = parseStatementPage(statement, "2026-10");
  assert.deepEqual(read?.rows.map(({date,amount,direction}) => ({date,amount,direction})), [
    {date:"2026-10-08",amount:100000,direction:"income"},
    {date:"2026-10-08",amount:20000,direction:"expense"},
  ]);
  assert.equal(parseStatementPage(statement.replace("20,000.00 0.00", "21,000.00 0.00"), "2026-10"), null);
  assert.equal(parseStatementPage(statement.replace("0.00 20,000.00 100,000.00 80,000.00", "0.00 21,000.00 100,000.00 80,000.00"), "2026-10"), null);
  assert.equal(parseStatementPage(statement.replace(/08\/10\/26 15:08:04[^\n]+\n/, ""), "2026-10"), null, "omitted text rows cannot pass the printed totals");
});

test("blu multiline rows require exact balances and both printed totals", () => {
  const text = `bluAccount
Date & Time Detail Transaksi | Ref Amount Remaining Balance
14 Oct 2026
Dana Masuk
200.000,00 201.393,91
14 Oct 2026 Transaksi Debit di Shop
- 155.200,00 46.193,91
31 Oct 2026
Bunga
11,60 46.205,51
Saldo Awal / Initial Balance 1.393,91
Total Pemasukan / Total Income 200.011,60
Total Pengeluaran / Total Expense -155.200,00
Saldo Akhir / Ending Balance 46.205,51`;
  const result = parseStatementPage(text,"2026-10");
  assert.deepEqual(result?.rows.map((r) => r.amount),[200000,155200,12]);
  assert.equal(result?.balance,4620551);
  assert.equal(parseStatementPage(text.replace("11,60 46.205,51","12,60 46.205,51"),"2026-10"),null);
  assert.equal(parseStatementPage(text.replace("200.011,60","200.012,60"),"2026-10"),null);
});

test("SeaBank carries integer-rupiah balances across English and Indonesian pages", () => {
  const first = `BANK STATEMENT
SAVINGS 58 0 1.000.069 1.000.127
DATE TRANSACTION OUTGOING (IDR) INCOMING (IDR) END BALANCE (IDR)
DANA
24 OCT 1.000.000 1.000.058
Transfer`;
  const read = parseStatementPage(first,"2026-10");
  assert.equal(read?.rows[0].amount,1000000);
  const second = `REKENING KORAN
TANGGAL TRANSAKSI KELUAR (IDR) MASUK (IDR) SALDO AKHIR (IDR)
Bunga Tabungan
25 OCT 69 1.000.127
Bunga`;
  assert.equal(parseStatementPage(second,"2026-10",read?.balance)?.rows[0].amount,69);
  assert.equal(parseStatementPage(second,"2026-10"),null);
  assert.equal(parseStatementPage(second.replace("69 1.000.127","70 1.000.127"),"2026-10",read?.balance),null);
});

test("BCA CR takes precedence over the BI-FAST TRANSFER DR description", () => {
  const text = `REKENING TAHAPAN XPRESI
01/10 SALDO AWAL 100,000.00
05/10 BI-FAST CR BIF TRANSFER DR 50,000.00
501
SYNTHETIC OWNER
05/10 KR OTOMATIS LLG-BNI 0938 20,000.00
05/10 SETORAN PEMINDAHAN 0998 30,000.00 200,000.00
SALDO AWAL : 100,000.00
SALDO AKHIR : 200,000.00`;
  assert.deepEqual(parseStatementPage(text,"2026-10")?.rows.map((r) => r.direction),["income","income","income"]);
  assert.equal(parseStatementPage(text.replace("30,000.00 200,000.00","31,000.00 200,000.00"),"2026-10"),null);
  assert.equal(parseStatementPage(`MATA UANG : SGD\n${text}`,"2026-10"),null,"foreign-currency amounts cannot be read as rupiah");
});

test("Jago document proof retains pocket identity across pages and rejects incomplete totals", async () => {
  const { parseJagoStatement } = await import("./statementLines");
  const first = `Monthly Statements October 2026
PERSONAL POCKETS
Main Pocket Previous Balance 100,00
Total Incoming +50,00
Total Outgoing -10,00
Pocket is created on 01 Sep 2021 Currency In IDR Closing Balance 140,00
01 Oct 2026 Other Pocket Pocket Money In +50,00 150,00
10:00 Movement between Pockets ID# synthetic`;
  const second = `Monthly Statements October 2026 Page 2
02 Oct 2026 Shop Payment -10,00 140,00
10:00 Main Pocket
Previous Balance 1,00
Small pocket
Total Incoming +0,45
Total Outgoing -0,09
Pocket is created on 01 Sep 2021 Currency In IDR Closing Balance 1,36
03 Oct 2026 Interest Interest +0,45 1,45
03 Oct 2026 Tax on Interest Tax on Interest -0,09 1,36`;
  const read = parseJagoStatement([first,second],"2026-10");
  assert.deepEqual(read?.map((p) => p.rows.length),[1,3]);
  assert.equal(read?.[0].rows[0].activity,"transfer");
  assert.equal(read?.[1].rows[0].statementAccount,"Main Pocket");
  assert.equal(read?.[1].rows[1].statementAccount,"Small pocket");
  assert.equal(read?.[1].rows[1].exactAmount,0.45);
  assert.equal(parseJagoStatement([first],"2026-10"),null);
  assert.equal(parseJagoStatement([first,second.replace("-10,00 140,00","-11,00 140,00")],"2026-10"),null);
  assert.equal(parseJagoStatement([first,second.replace("Total Incoming +0,45","Total Incoming +0,46")],"2026-10"),null);
});

test("GoPay document totals distinguish Coins, refunds and funding sources", async () => {
  const {parseGoPayStatement} = await import("./statementLines");
  const first = `E-statement Halaman 1 dari 2
Total Coins didapatkan Total Coins dipakai Total pemasukan Total pengeluaran
10 8 Rp5.000 Rp20.000
01/10/2026 Synthetic Shop A120261001123456ABC Tabungan by Jago -Rp20.000
12:00 abcdefID
01/10/2026 Cashback 0120261001123456ABC GoPay Coins 10
12:00 abcdefID`;
  const second = `E-statement Halaman 2 dari 2
02/10/2026 Refund 0120261002123456ABC xx-1234 Rp5.000
12:00 abcdefID
02/10/2026 Shop 0120261002123457ABC GoPay Coins -8
12:00 abcdefID`;
  const read = parseGoPayStatement([first,second],"2026-10");
  assert.deepEqual(read?.map(p=>p.rows.length),[2,2]);
  assert.equal(read?.[0].rows[0].statementAccount,"Tabungan by Jago");
  assert.equal(read?.[0].rows[1].activity,"reward");
  assert.equal(read?.[1].rows[0].activity,"refund");
  assert.equal(read?.[1].rows[0].paymentMethod,"xx-1234");
  assert.equal(parseGoPayStatement([first],"2026-10"),null);
  assert.equal(parseGoPayStatement([first,second.replace("Rp5.000\n12:00","Rp6.000\n12:00")],"2026-10"),null);
  assert.equal(parseGoPayStatement([first.replace("Coins 10","Coins 11"),second],"2026-10"),null);
});

test("BCA card reading reconciles debt and uses transaction dates before posting dates", async () => {
  const {parseBcaCardStatement}=await import("./statementLines");
  const pages=[`REKENING KARTU KREDIT
TANGGAL REKENING : 08 OKTOBER 2026
VISA CARD
SALDO SEBELUMNYA 100.000
1111-11XX-XXXX-1234 Synthetic
07-SEP 09-SEP Shop 50.000
07-SEP 09-SEP REVERSAL Shop 10.000 CR
SUBTOTAL TRANSAKSI 40.000`, `REKENING KARTU KREDIT
08-OKT 08-OKT PEMBAYARAN - MYBCA 60.000 CR
SUBTOTAL 80.000
TOTAL 80.000`];
  const read=parseBcaCardStatement(pages,"2026-10");
  assert.deepEqual(read?.map(p=>p.rows.length),[2,1]);
  assert.equal(read?.[0].rows[0].date,"2026-09-07");
  assert.equal(read?.[0].rows[0].statementAccount,"VISA CARD · 1234");
  assert.equal(read?.[0].rows[1].activity,"refund");
  assert.equal(read?.[1].rows[0].activity,"card_payment");
  assert.equal(read?.[1].rows[0].direction,"income");
  assert.equal(read?.[1].rows[0].check,"card_statement");
  assert.equal(parseBcaCardStatement([pages[0]],"2026-10"),null);
  assert.equal(parseBcaCardStatement([pages[0].replace("50.000","51.000"),pages[1]],"2026-10"),null);
  assert.equal(parseBcaCardStatement([pages[0],pages[1].replace("TOTAL 80.000","TOTAL 81.000")],"2026-10"),null);
});

test("bank debit and card credit both recognize one existing card payment", () => {
  const ledger = emptyData();
  ledger.accounts = ["BCA"];
  ledger.creditCards = [{id:"card", name:"VISA"}] as typeof ledger.creditCards;
  ledger.transactions = [tx({id:"payment",kind:"card_payment",cardId:"card",account:"BCA",amount:60000,date:"2026-10-08"})];
  const debit = row({id:"debit",amount:60000,date:"2026-10-08",activity:"card_payment"});
  const credit = row({id:"credit",sourceId:"card-pdf",account:"VISA",amount:60000,date:"2026-10-08",direction:"income",activity:"card_payment"});
  const result=analyzeStatement([debit,credit],ledger);
  for(const id of ["debit","credit"]) assert.equal((verdict(result,id) as {transactionId?:string})?.transactionId,"payment");
  assert.notEqual(verdict(analyzeStatement([credit,{...credit,id:"repeated"}],ledger),"credit")?.kind,"linked","duplicate credits require review");
  ledger.transactions.push(tx({...ledger.transactions[0],id:"second-payment"}));
  assert.notEqual(verdict(analyzeStatement([credit],ledger),"credit")?.kind,"linked","equal candidate payments require review");
});

test("BCA document keeps FX and fractional pockets separate from the rupiah account", async () => {
  const {parseBcaStatement}=await import("./statementLines");
  const section=(currency:string,amount:string)=>`REKENING TAHAPAN XPRESI
MATA UANG : ${currency}
FASILITAS : POKET
01/10 SALDO AWAL 10.00
02/10 BUNGA POKET ${amount} ${amount==='0.15'?'10.15':'12.00'}
SALDO AWAL : 10.00
MUTASI CR : ${amount} 1
MUTASI DB : 0.00 0
SALDO AKHIR : ${amount==='0.15'?'10.15':'12.00'}`;
  const read=parseBcaStatement([section("IDR","0.15"),section("SGD","2.00")],"2026-10");
  assert.equal(read?.[0].rows[0].exactAmount,0.15);
  assert.equal(read?.[1].rows[0].currency,"SGD");
  assert.equal(read?.[1].rows[0].check,"currency");
  assert.equal(parseBcaStatement([section("IDR","0.15").replace("MUTASI CR : 0.15 1","MUTASI CR : 0.15 2")],"2026-10"),null);
  const foreign=row({currency:"SGD",amount:50000});
  assert.equal(analyzeStatement([foreign],{...data,transactions:[tx({})]}).verdicts.has(foreign.id),false);
});

test("different-language sources cannot silently add the same new account movement twice", () => {
  const first=row({id:"en",sourceId:"english",name:"Savings Interest",amount:69,direction:"income",activity:"interest",proven:true});
  const second={...first,id:"id",sourceId:"indonesian",name:"Bunga Tabungan"};
  const result=analyzeStatement([first,second],{...data,transactions:[]});
  for(const r of [first,second]){
    assert.equal((verdict(result,r.id) as {reason?:string})?.reason,"duplicate_source");
    assert.equal(applyVerdict({...r,page:1,pocketId:"",decision:"ready"},verdict(result,r.id)).decision,"later");
  }
  const confirmed=analyzeStatement([{...first,confirmedSeparate:true,userDecided:true},second],{...data,transactions:[]});
  assert.equal(verdict(confirmed,"en")?.kind,"new");
  assert.equal(verdict(analyzeStatement([first,{...second,account:"Cash"}],{...data,transactions:[]}),"en")?.kind,"new");
});


test("a DANA observation cannot verify an existing route to Jago", () => {
  const transactions = [tx({ id: "out", kind: "account_transfer", transferId: "move", name: "Transfer to Jago" }), tx({ id: "in", kind: "account_transfer", transferId: "move", account: "Jago", type: "income" })];
  const result = analyzeStatement([row({ activity: "topup", name: "Topup DANA" })], { ...data, transactions });
  assert.deepEqual(result.verdicts.get("r1"), { kind: "look", reason: "route_conflict", candidates: ["out"] });
});
test("an unrelated partial DANA upload does not hide an unobserved transfer leg", () => {
  const transfer = row({ activity: "topup", name: "Topup DANA" });
  const partial = row({ id: "partial", account: "DANA", date: "2026-10-01", name: "Coffee" });
  const result = analyzeStatement([transfer, partial], { ...data, transactions: [] }, { coverage: [] });
  assert.equal(result.verdicts.get("r1")?.kind, "transfer");
  const applied = applyVerdict({ ...transfer, page: 1, decision: "later", pocketId: "" }, result.verdicts.get("r1"));
  assert.equal(applied.decision, "later");
  assert.deepEqual(result.onlyInSaku, []);
});

test("DANA summary validates details without inventing balances or entries", () => {
 const summary = { from: "2026-10-01", to: "2026-10-31", incoming: 15500000, outgoing: 15326120 };
 const amounts = [8000000,1000000,500000,6000000,-8000000,-1000000,-6000000,-287390,-990,-37740];
 const details = amounts.map((amount,i) => ({ ...row({ id: `dana-${i}`, amount: Math.abs(amount), direction: amount > 0 ? "income" : "expense" }), page: 1, decision: "later" as const, pocketId: "" }));
 assert.deepEqual(compareStatementSummary(summary, details), { incoming:15500000, outgoing:15326120, matches:true });
 assert.equal(compareStatementSummary(summary, []).matches,false);
 assert.equal(compareStatementSummary(summary, details.slice(1)).matches,false);
 assert.equal(details.length,10);
});

test("proven internal Jago pocket moves have no new financial effect", () => {
 const rows = [row({ id:"out", account:"Jago", statementAccount:"Main", activity:"transfer", proven:true, name:"Movement between Pockets" }), row({id:"in",account:"Jago",statementAccount:"Savings",activity:"transfer",proven:true,name:"Pocket Money In",direction:"income"})];
 const result=analyzeStatement(rows,{...data,transactions:[]},{coverage:[]});
 assert.equal(result.verdicts.get("out")?.kind,"internal");
 assert.equal(result.verdicts.get("in")?.kind,"internal");
 assert.equal(applyVerdict({...rows[0],page:1,pocketId:"",decision:"later"},result.verdicts.get("out")).decision,"skip");
});
test("outside observations naming DANA do not collapse into a direct bank route",()=>{
 const rows=[row({name:"Topup DANA",activity:"topup"}),row({id:"jago-in",account:"Jago",direction:"income",name:"Incoming from DANA",activity:"transfer"})];
 const result=analyzeStatement(rows,{...data,transactions:[]},{coverage:[]});
 for(const v of result.verdicts.values()) assert.ok(v.kind!=="transfer" || !v.partnerRowId);
});

test("two internal debits cannot consume the same Jago pocket credit", () => {
 const a=row({id:"a",account:"Jago",statementAccount:"Main",activity:"transfer",proven:true,name:"Movement between Pockets"});
 const rows=[a,{...a,id:"b"},{...a,id:"c",statementAccount:"Savings",direction:"income" as const}];
 const result=analyzeStatement(rows,{...data,transactions:[]},{coverage:[]});
 assert.ok([...result.verdicts.values()].every(v=>v.kind!=="internal"));
});

test("Only in Saku respects explicit disjoint periods and zero-transaction statements",()=>{
 const transactions=[tx({id:"start",date:"2026-10-01"}),tx({id:"gap",date:"2026-10-15"}),tx({id:"end",date:"2026-10-31"})];
 const coverage=[{account:"BCA",from:"2026-10-01",to:"2026-10-03",complete:true},{account:"BCA",from:"2026-10-28",to:"2026-10-31",complete:true}];
 assert.deepEqual(analyzeStatement([],{...data,transactions},{coverage}).onlyInSaku.map(t=>t.id),["start","end"]);
 assert.deepEqual(analyzeStatement([],{...data,transactions},{coverage:coverage.map(p=>({...p,complete:false}))}).onlyInSaku,[]);
});

test("generic transfer labels cannot silently pair unrelated incoming and outgoing money",()=>{
 const rows=[row({id:"out",name:"Transfer to Alice",activity:"transfer"}),row({id:"in",account:"Jago",direction:"income",name:"Transfer from Bob",activity:"transfer"})];
 const result=analyzeStatement(rows,{...data,transactions:[]},{coverage:[]});
 assert.equal(result.verdicts.get("out")?.kind,"look");assert.equal(result.verdicts.get("in")?.kind,"look");
 const confirmed=analyzeStatement([{...rows[0],pairRowId:"in"},rows[1]],{...data,transactions:[]},{coverage:[]});
 assert.equal(confirmed.verdicts.get("out")?.kind,"transfer");
});
