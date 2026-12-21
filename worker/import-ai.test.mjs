import assert from "node:assert/strict";
import { DAILY_CAP, RESERVATION, aiImportAvailable, dateFromPrintedEvidence, importMessages, importVerificationMessages, mergeImportPasses, neuronsUsed, parseImportAnswer, parseImportSummary, validateImportInput } from "./import-ai.js";

assert.equal(aiImportAvailable({ AI_IMPORT_ENABLED: "true", AI: {} }), true);
assert.equal(aiImportAvailable({ AI_IMPORT_ENABLED: "false", AI: {} }), false);
assert.equal(aiImportAvailable({ AI_IMPORT_ENABLED: "true" }), false);

const input = validateImportInput({ kind: "text", month: "2026-10", text: "10/10 TOKOPEDIA 41.244 DB" });
const nativeOcrPage = { kind: "image", month: "2025-12", source: "mandiri", pdfPage: true, image: "data:image/jpeg;base64,AA==", ocrText: "03/12/2025 08:03:59 0.00 283,013,200.00 555,881,000.00" };
const nativeOcrInput = validateImportInput(nativeOcrPage);
assert.equal(nativeOcrInput.ocrText, nativeOcrPage.ocrText);
const firstOcrMessages = importMessages(nativeOcrInput);
assert.match(firstOcrMessages[1].content[0].text, /Untrusted on-device OCR/);
assert.ok(firstOcrMessages[1].content[0].text.includes(nativeOcrPage.ocrText));
const independentImageCheck = importVerificationMessages({...nativeOcrInput,bank:"bsi"}, [{name:"Untrusted first-pass spelling",date:"2025-06-10",dateEvidence:"2025-06-10 10:34.00",amount:30000000,direction:"expense"}]);
assert.ok(!independentImageCheck[1].content[0].text.includes(nativeOcrPage.ocrText), "the visual verifier must not copy the same native-OCR recognition error");
assert.ok(!independentImageCheck[1].content[0].text.includes("Untrusted first-pass spelling"), "the image verifier reads independently before server-side merging");
assert.equal(independentImageCheck[1].content[1].image_url.url, nativeOcrInput.image, "verification uses the identical source image");
assert.ok(independentImageCheck[1].content[0].text.includes('"amount":30000000') && independentImageCheck[1].content[0].text.includes('"direction":"expense"'), "BSI keeps financial candidates as untrusted checks while isolating names");
for(const bank of ["cimb","bni","mandiri"]){assert.ok(importVerificationMessages({...nativeOcrInput,bank},[])[1].content[0].text.includes(nativeOcrPage.ocrText), "other banks retain their proven OCR-assisted verifier");}
assert.equal(validateImportInput({ ...nativeOcrPage, ocrText: " " }).ocrText, undefined);
assert.throws(() => validateImportInput({ ...nativeOcrPage, ocrText: "x".repeat(24001) }));
assert.throws(() => validateImportInput({ ...nativeOcrPage, ocrText: ["not text"] }));
assert.equal(importMessages(input)[1].content.includes("TOKOPEDIA"), true);
const bcaLine = "05/10 TRSF E-BANKING DB 0510/TEST/REF01 500,000.00 DB 1,500,000.00";
const bcaDescription = "TRSF E-BANKING DB 0510/TEST/REF01";
const bcaRead = (cleanName, name = bcaDescription) => ({ response: JSON.stringify({ rows: [{ dateEvidence: "05/10", name, cleanName, amount: 500000, direction: "expense" }] }) });
const genericBcaRead = bcaRead("E-Banking");
const bcaPage = (next) => `REKENING TAHAPAN\n${bcaLine}\n${next}`;
assert.equal(parseImportAnswer(genericBcaRead, "text", "2026-10", bcaPage("SINTA ANGGRAINI BANK JAGO"))[0].cleanName, "SINTA ANGGRAINI BANK JAGO");
assert.equal(parseImportAnswer(bcaRead("Bank Jago"), "text", "2026-10", bcaPage("SINTA ANGGRAINI BANK JAGO"))[0].cleanName, "SINTA ANGGRAINI BANK JAGO");
assert.equal(parseImportAnswer(genericBcaRead, "text", "2026-10", bcaPage("Saldo Akhir"))[0].cleanName, "E-Banking");
assert.equal(parseImportAnswer(genericBcaRead, "text", "2026-10", bcaPage(`SINTA ANGGRAINI\n${bcaLine}\nMIRA SETIAWAN`))[0].cleanName, "E-Banking");
const bcaSource = bcaPage("SINTA ANGGRAINI BANK JAGO");
const bcaFirst = parseImportAnswer(bcaRead("Bank Jago"), "text", "2026-10", bcaSource);
const bcaSecond = parseImportAnswer(bcaRead("Sinta Anggraini Bank Jago", `${bcaDescription} SINTA ANGGRAINI BANK JAGO`), "text", "2026-10", bcaSource);
assert.deepEqual(mergeImportPasses(bcaFirst, bcaSecond), bcaSecond, "BCA reads with and without the same printed continuation describe one transaction");
const verification = importVerificationMessages(input, [{ date: "2026-10-10", name: "TOKOPEDIA", amount: 41244, direction: "expense", activity: "purchase" }]);
assert.equal(verification[1].content.includes("Second accuracy pass"), true);
assert.equal(verification[1].content.includes("First-pass candidates"), true);
assert.equal(verification[1].content.includes("TOKOPEDIA"), true);
const firstPass = [
  { date: "2026-10-10", dateEvidence: "10/10/2026", name: "Synthetic cafe", paymentMethod: "", amount: 2800, direction: "expense", activity: "purchase" },
  { date: "2026-10-10", dateEvidence: "10/10/2026", name: "Synthetic omitted row", paymentMethod: "", amount: 5000, direction: "expense", activity: "fee" },
];
const secondPass = [
  { date: "2026-10-10", dateEvidence: "10/10/2026", name: "Synthetic cafe", paymentMethod: "", amount: 28000, direction: "expense", activity: "purchase" },
  { date: "2026-10-10", dateEvidence: "10/10/2026", name: "Synthetic newly found row", paymentMethod: "", amount: 7000, direction: "expense", activity: "purchase" },
];
assert.deepEqual(mergeImportPasses(firstPass, secondPass), [
  secondPass[0],
  { ...firstPass[1], direction: "unknown", activity: "unknown" },
  secondPass[1],
], "the second pass corrects aligned rows, adds discoveries, and cannot silently discard first-pass-only candidates");
assert.throws(() => validateImportInput({ kind: "image", month: "2026-10", image: "data:image/svg+xml;base64,AA==" }));
assert.equal(DAILY_CAP, 4000);
assert.equal(RESERVATION, 2500);
assert.equal(DAILY_CAP * 2, 8000);
const response = { choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ rows: [{ date: "2026-10-10", name: "Tokopedia", amount: 41244, direction: "expense", activity: "purchase" }] }) } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } };
assert.deepEqual(parseImportAnswer(response)[0], { date: "", dateEvidence: "", name: "Tokopedia", cleanName: "Tokopedia", paymentMethod: "", amount: 41244, direction: "expense", activity: "purchase" });
assert.equal(dateFromPrintedEvidence("Kemarin 05 Sep 2025"), "2025-09-05");
assert.equal(dateFromPrintedEvidence("Jumat 9 Okt 2026"), "2026-10-09");
assert.equal(dateFromPrintedEvidence("14/10/2026 Â· 08:12"), "2026-10-14");
assert.equal(dateFromPrintedEvidence("Tanggal Pembukuan 14/10/2026; Tanggal Transaksi 13/10/2026"), "2026-10-13");
assert.equal(dateFromPrintedEvidence("Transaction date 13 Oct 2026; Posting date 14 Oct 2026"), "2026-10-13");
assert.equal(dateFromPrintedEvidence("Posting date 14 Oct 2026"), "");
assert.equal(dateFromPrintedEvidence("Transaction date 13 Oct; Posting date 14 Oct 2026"), "");
assert.equal(dateFromPrintedEvidence("Tanggal Transaksi 13 Okt; Tanggal Pembukuan 14 Okt", "2026-10"), "2026-10-13");
assert.equal(dateFromPrintedEvidence("13/10", "2026-10"), "2026-10-13");
assert.equal(dateFromPrintedEvidence("13 Oct", "2026-09"), "");
assert.equal(dateFromPrintedEvidence("31/10", "2026-10"), "2026-10-31");
assert.equal(dateFromPrintedEvidence("31/02", "2026-02"), "");
assert.equal(dateFromPrintedEvidence("31 Feb 2026"), "");
const screenshotRow = (dateEvidence) => parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-12", dateEvidence, name: "Fabricated wallet payment", amount: 39200, direction: "expense", activity: "purchase" }] }) }, "image")[0];
assert.equal(screenshotRow("Kemarin 05 Sep 2025").date, "2025-09-05", "printed group date overrides an incorrect model-converted date");
assert.equal(screenshotRow("").date, "", "an image row without a full printed date waits for review");
assert.equal(screenshotRow("Kemarin").date, "", "relative labels alone are not calendar evidence");
assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-13", dateEvidence: "13 Oct", name: "Fabricated screenshot purchase", amount: 28000, direction: "expense", activity: "purchase" }] }) }, "image", "2026-10")[0].date, "", "screenshot dates need a printed year even when the selected month matches");
const scannedRows = (statementPeriod, bank = "mandiri", dateEvidence = "17/12") => parseImportAnswer({ response: JSON.stringify({ statementPeriod, rows: [
  { name: "Saldo Pemindahan", amount: 0, dateEvidence: "16/12" },
  { name: "Synthetic transfer", amount: 28000, date: "2026-12-17", dateEvidence, direction: "income" },
] }) }, "image", "2026-12", "", bank);
const statementPeriod = { from: "2019-12-01", to: "2019-12-31" };
const corporateMandiriPeriod = { from: "2025-12-01", to: "2025-12-31" };
const corporateMandiri = (dateEvidence = "03/12/25 08:03:59", period = corporateMandiriPeriod, bank = "mandiri", cleanName = "MCM", name = "SPAN 259991320713537000001 00001 MCM InhouseTrf ntah berupa Program BOPTN Mahasiswa") => parseImportAnswer({ response: JSON.stringify({ statementPeriod: period, rows: [{ dateEvidence, name, cleanName, amount: 283013200, direction: "income" }] }) }, "image", "2026-12", "", bank, true)[0];
assert.equal(corporateMandiri().date, "2025-12-03", "the real abbreviated timestamp uses only its matching printed period, not the selected year");
assert.match(corporateMandiri().cleanName, /BOPTN Mahasiswa/, "a printed payment purpose replaces the routing label MCM");
assert.match(corporateMandiri(undefined, undefined, "mandiri", "SPAN").cleanName, /BOPTN Mahasiswa/);
const splitMandiriReference = "SPAN 259991320713537 000001 00001 MCM InhouseTrt ntah berupa 00001 Program BOPTN Mahasiswa";
const splitMandiriPurpose = corporateMandiri(undefined, undefined, "mandiri", splitMandiriReference, splitMandiriReference);
assert.match(splitMandiriPurpose.cleanName, /BOPTN Mahasiswa/, "split OCR voucher codes cannot consume the displayed purpose");
assert.doesNotMatch(splitMandiriPurpose.cleanName, /\d{4}/);
for (const evidence of ["03/12/24 08:03:59", "03/11/25 08:03:59", "31/02/25 08:03:59", "03/12/25 99:03:59", "03/12/25 04/12/25"]) assert.equal(corporateMandiri(evidence).date, "");
assert.equal(corporateMandiri("03/12/25", null).date, "", "missing printed period cannot supply a century");
assert.equal(corporateMandiri("03/12/25", corporateMandiriPeriod, "bni").date, "", "other bank readers keep their existing date rules");
const institutionalMandiriName = "MCM Outw CN LPPM Universitas Harapan Medan Clearing Fee99102";
assert.equal(corporateMandiri(undefined, undefined, "mandiri", "LPPM", institutionalMandiriName).cleanName, "LPPM Universitas Harapan Medan");
assert.equal(corporateMandiri(undefined, undefined, "mandiri", "Universitas Harapan Medan", institutionalMandiriName).cleanName, "Universitas Harapan Medan");
assert.equal(corporateMandiri(undefined, undefined, "bni", "LPPM", institutionalMandiriName).cleanName, "LPPM");
assert.deepEqual(scannedRows(statementPeriod).map(row => row.date), ["2019-12-17"], "the printed period supplies the year and a zero-amount carried balance is excluded");
assert.equal(scannedRows({ ...statementPeriod, to: "2019-12-15" })[0].date, "", "a partial date outside the printed period waits for review");
assert.equal(scannedRows({ ...statementPeriod, from: "2019-11-31" })[0].date, "", "an invalid period never supplies a year");
assert.equal(scannedRows(statementPeriod, "mandiri", "7/12 17/12")[0].date, "", "ambiguous evidence containing two dates waits for review");
assert.equal(scannedRows(statementPeriod, "bni").at(-1).date, "", "other screenshot readers keep the full-date rule");
const bniFee = { name: "BY TRX BIFAST", dateEvidence: "30/06/2025 00.00.00", amount: 2500, direction: "expense", activity: "transfer" };
const classifyBni = (row) => parseImportAnswer({ response: JSON.stringify({ rows: [row] }) }, "image", "2025-06", "", "bni", true)[0].activity;
assert.equal(classifyBni(bniFee), "fee");
assert.equal(classifyBni({ ...bniFee, activity: "pending" }), "pending");
assert.equal(classifyBni({ ...bniFee, name: "PEMINDAHAN KE" }), "transfer");
// Public Batam BNI 2024 table: the year is printed above abbreviated row dates.
const batamBniRow = { dateEvidence: "31 Jan", name: "by System CHEQUE KEMBA", amount: 1293904, direction: "income" };
const batamBniDate = (statementYear, row = batamBniRow, bank = "bni", pdfPage = true) => parseImportAnswer(
  { response: JSON.stringify({ statementYear, rows: [row] }) }, "image", "2026-12", "", bank, pdfPage,
)[0].date;
assert.equal(batamBniDate("2024"), "2024-01-31");
assert.equal(batamBniDate(2024), "2024-01-31");
assert.equal(batamBniDate("2024", { ...batamBniRow, dateEvidence: "29 Feb" }), "2024-02-29");
assert.equal(batamBniDate("2024", { ...batamBniRow, dateEvidence: "29/02" }), "2024-02-29");
assert.equal(batamBniDate("2025", { ...batamBniRow, dateEvidence: "29 Feb" }), "");
for (const year of [undefined, "", "2024-2025", "2024 January", [2024], 2024.1]) assert.equal(batamBniDate(year), "");
assert.equal(batamBniDate("2024", batamBniRow, "bni", false), "");
assert.equal(batamBniDate("2024", batamBniRow, "bri"), "");
assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ ...batamBniRow, cleanName: "System" }] }) }, "image", "", "", "bni", true)[0].cleanName, "CHEQUE KEMBA", "the BNI processing user is not the transaction description");
assert.match(importMessages({ kind: "image", source: "bni", pdfPage: true })[0].content, /Never take it from the selected review month/);
const bniShortDescription = { ...batamBniRow, name: "CHEQUE KEMBA" };
const bniProcessingDescription = { ...batamBniRow, name: "by System CHEQUE KEMBA" };
assert.deepEqual(mergeImportPasses([bniShortDescription], [bniProcessingDescription], "bni"), [bniProcessingDescription], "BNI processing-user text cannot duplicate a transaction across reads");
assert.equal(mergeImportPasses([bniShortDescription, bniShortDescription], [bniProcessingDescription, bniProcessingDescription], "bni").length, 2, "each repeated occurrence is consumed only once");
assert.equal(mergeImportPasses([bniShortDescription], [{ ...bniProcessingDescription, name: "by System OTHER DESCRIPTION" }], "bni").length, 2);
assert.equal(mergeImportPasses([bniShortDescription], [bniProcessingDescription], "bca").length, 2, "BNI processing text does not change another bank's matching");
const shopeeTopup = { name: "Isi Saldo\nDari Bank Transfer", cleanName: "Bank Transfer", dateEvidence: "05 Juli 2024", amount: 100000, direction: "income", activity: "topup" };
const [parsedShopeeTopup] = parseImportAnswer({ response: JSON.stringify({ rows: [shopeeTopup] }) }, "image", "2024-07", "", "shopeepay");
assert.equal(parsedShopeeTopup.cleanName, "Isi Saldo");
assert.equal(parsedShopeeTopup.name, shopeeTopup.name);
const ovoTransfer = { date: "", dateEvidence: "", name: "Transfer to Outgoing Transfer", amount: 20263, direction: "expense", activity: "transfer" };
const ovoTransferShort = { ...ovoTransfer, name: "Outgoing Transfer" };
const ovoTransferFee = { ...ovoTransfer, name: "Fee Outgoing Transfer", amount: 2500, activity: "fee" };
assert.deepEqual(mergeImportPasses([ovoTransferShort, ovoTransferFee], [ovoTransfer, ovoTransferFee], "ovo"), [ovoTransfer, ovoTransferFee]);
assert.equal(mergeImportPasses([ovoTransferShort], [ovoTransferFee], "ovo").length, 2);
assert.equal(mergeImportPasses(scannedRows(statementPeriod), scannedRows(undefined), "mandiri")[0].date, "2019-12-17", "a second read of the same date cell can retain the year from the first read's printed period");
const bcaPdfImage = { kind: "image", source: "bca", month: "2026-02", image: "data:image/jpeg;base64,AAAA", pdfPage: true };
const ovoHistoryImage = { ...bcaPdfImage, source: "ovo", pdfPage: false };
assert.match(importMessages(ovoHistoryImage)[0].content, /visible Rp amount is OVO Cash even when the label OVO Cash is absent/);
assert.match(importMessages(ovoHistoryImage)[0].content, /Always return a JSON object containing the rows array/);
const permataHistoryImage = { ...ovoHistoryImage, source: "permata" };
const permataHistoryPrompt = importMessages(permataHistoryImage)[0].content;
assert.match(permataHistoryPrompt, /red IDR amount means money out and a green IDR amount means money in/);
assert.match(permataHistoryPrompt, /blurred, obscured or unreadable/);
assert.doesNotMatch(importMessages(ovoHistoryImage)[0].content, /red IDR amount means money out/);
const ovoPrinted = "OVO\nHome Deals Finan.. Wallet History\n07 MEI 2018\nSky Parking\nPayment -Rp3.0O0\n+OVO Points 900\nHypermart\nRewards +OVO Points 150\nHypermart\nPayment -OVO Points 33.601\n06 MEI 2018\nSky Parking\nPayment -Rp3.O00\n+OVO Points 900";
assert.deepEqual(importMessages({ ...ovoHistoryImage, ocrText: ovoPrinted }), importMessages(ovoHistoryImage), "the OVO evidence is for deterministic filtering and does not alter the model prompt");
const ovoResponse = { response: JSON.stringify({ rows: [
  { dateEvidence: "07 MEI 2018", amount: 3000, name: "Sky Parking\nPayment", direction: "expense" },
  { dateEvidence: "07 MEI 2018", amount: 0, name: "Hypermart\nRewards", direction: "unknown" },
  { dateEvidence: "07 MEI 2018", amount: 0, name: "Hypermart\nPayment", direction: "unknown" },
  { dateEvidence: "06 MEI 2018", amount: 3000, name: "Sky Parking\nPayment", direction: "expense" },
] }) };
assert.deepEqual(parseImportAnswer(ovoResponse, "image", "2018-05", ovoPrinted, "ovo").map(row => row.amount), [3000, 3000]);
assert.equal(parseImportAnswer(ovoResponse, "image", "2018-05", "", "ovo").length, 4, "without explicit points evidence, keep unresolved rows");
assert.equal(parseImportAnswer(ovoResponse, "image", "2018-05", ovoPrinted.replace("06 MEI 2018", "Hypermart\nPayment -Rp3.000\n06 MEI 2018"), "ovo").length, 3, "a same-merchant cash row makes the zero candidate ambiguous");
assert.equal(validateImportInput(bcaPdfImage).pdfPage, true);
assert.equal(validateImportInput({ ...bcaPdfImage, pdfPage: "true" }).pdfPage, undefined);
assert.match(importMessages(bcaPdfImage)[0].content, /Take the amount from MUTASI/);
const bcaPdfRows = (statementMonth, pdfPage = true) => parseImportAnswer({ response: JSON.stringify({ statementMonth, rows: [
  { name: "Saldo Awal", amount: 100000, dateEvidence: "01/02" },
  { name: "Biaya", amount: 2500, dateEvidence: "29/02", direction: "expense" },
  { name: "Transfer", amount: 75000, dateEvidence: "01/03", direction: "income" },
] }) }, "image", bcaPdfImage.month, "", "bca", pdfPage);
assert.deepEqual(bcaPdfRows("FEBRUARI 2024").map(row => [row.name, row.date]), [["Biaya", "2024-02-29"], ["Transfer", ""]]);
assert.equal(bcaPdfRows("February 2026")[0].date, "", "a non-leap date must wait for review");
assert.equal(bcaPdfRows(undefined)[0].date, "", "the review month cannot supply the PDF's printed year");
assert.equal(bcaPdfRows("FEBRUARI 2024", false)[1].date, "", "an unmarked screenshot cannot supply a year this way");
const btnPdf = { ...bcaPdfImage, source: "btn", month: "2026-11" };
assert.match(importMessages(btnPdf)[0].content, /one transaction per printed number/);
const btnCredits = [41, 42, 43].map(statementRowNumber => ({
  statementRowNumber, dateEvidence: "09/09", amount: "13,500.00", direction: "income", activity: "income",
}));
const btnPdfRows = (statementMonth, pdfPage = true) => parseImportAnswer(
  { response: JSON.stringify({ statementMonth, rows: btnCredits }) }, "image", btnPdf.month, "", "btn", pdfPage,
);
assert.deepEqual(btnPdfRows("September 2026").map(({ date, amount }) => [date, amount]),
  [["2026-09-09", 13500], ["2026-09-09", 13500], ["2026-09-09", 13500]]);
assert.equal(btnPdfRows("October 2026")[0].date, "", "a conflicting printed month leaves the date for review");
assert.equal(btnPdfRows(undefined)[0].date, "", "the selected month cannot supply the BTN PDF's printed year");
assert.equal(btnPdfRows("September 2026", false)[0].date, "", "the fallback is restricted to a scanned PDF");
const btnOcrHeader = "01/10/2026, 07:27 cashmanagement.btn.co.id/corp/front/accountstatement.do ?action=doPrint\nAccount Statement\nPerlod :01-Sep-2026 - 30-Sep-2026\nNo. Posting Posting Eff Eff Description Debit Credit Balance";
const btnOcrRows = (header, evidence = "09/09", statementMonth) => parseImportAnswer(
  { response: JSON.stringify({ statementMonth, rows: [{ ...btnCredits[0], dateEvidence: evidence }] }) }, "image", btnPdf.month, header, "btn", true,
);
assert.equal(btnOcrRows(btnOcrHeader)[0].date, "2026-09-09");
assert.equal(btnOcrRows(btnOcrHeader, "09/10", "October 2026")[0].date, "", "a printed row outside the corroborated period stays undated");
assert.equal(btnOcrRows(btnOcrHeader.replace("01-Sep-2026", "10-Sep-2026"))[0].date, "");
assert.equal(btnOcrRows(btnOcrHeader.replace("30-Sep-2026", "30-Oct-2026"))[0].date, "");
assert.equal(btnOcrRows(btnOcrHeader.replace("cashmanagement.btn.co.id", "example.invalid"))[0].date, "");
const btnFirstRead = btnPdfRows("September 2026").slice(0, 2);
const btnSecondRead = btnPdfRows("September 2026").map(row => ({ ...row, name: "Credit" }));
assert.deepEqual(mergeImportPasses(btnFirstRead, btnSecondRead, "btn").map(row => row.statementRowNumber), [41, 42, 43],
  "match changed descriptions by printed row number and recover a repeated credit missing from the first pass");
const btnDistinctReads = mergeImportPasses(btnFirstRead.slice(0, 1), btnSecondRead.slice(1, 2), "btn");
assert.deepEqual(btnDistinctReads.map(row => [row.statementRowNumber, row.direction]), [[41, "unknown"], [42, "income"]],
  "identical credits with different printed row numbers stay separate");
const bsiCredit = { date: "2025-06-03", dateEvidence: "2025-06-03 12:13:00", amount: 60_000_000, direction: "income", name: "CR" };
const bsiVerified = { ...bsiCredit, name: "" };
assert.deepEqual(mergeImportPasses([bsiCredit], [bsiVerified], "bsi"), [bsiVerified],
  "BSI reads with the same full printed timestamp and amount can disagree on the description");
const bsiPunctuatedTime = { ...bsiCredit, dateEvidence: "2025-06-03 12:13.00" };
assert.deepEqual(mergeImportPasses([bsiPunctuatedTime], [bsiVerified], "bsi"), [bsiVerified], "a colon/dot OCR separator cannot duplicate the same full BSI timestamp and amount");
assert.equal(mergeImportPasses([bsiPunctuatedTime,bsiPunctuatedTime], [bsiVerified,bsiVerified], "bsi").length, 2, "equal occurrences still match one-to-one");
assert.equal(mergeImportPasses([bsiPunctuatedTime], [{...bsiVerified,amount:1}], "bsi").length, 2, "punctuation equivalence never ignores amounts");
assert.equal(mergeImportPasses([bsiPunctuatedTime], [{...bsiVerified,direction:"expense"}], "bsi").length, 2, "timestamp matching never ignores conflicting money directions");
assert.equal(mergeImportPasses([bsiPunctuatedTime], [{...bsiVerified,dateEvidence:"2025-06-03 12:14:00"}], "bsi").length, 2, "distinct printed minutes stay separate");
assert.equal(mergeImportPasses([bsiPunctuatedTime], [bsiVerified], "bni").length, 2, "the BSI timestamp rule does not change another bank");
const bsiDebit = { date: "2025-06-28", dateEvidence: "2025-06-28 17:14:00", amount: 2_000_000, direction: "expense", name: "" };
const bsiLaterDebit = { ...bsiDebit, dateEvidence: "2025-06-28 17:21:00" };
assert.equal(mergeImportPasses([bsiDebit], [bsiLaterDebit], "bsi").length, 2,
  "separate BSI timestamps preserve repeated amounts");
const cimbPeriod = { from: "2021-12-01", to: "2021-12-31" };
const cimbCheque = { date: "2021-12-01", dateEvidence: "01/12", amount: 1900000, direction: "expense", name: "CASH CHQ DR\nCLEARING CIMB JKT TOMANG\nTOL", cleanName: "CIMB Niaga" };
const cimbBdsCheque = { ...cimbCheque, name: "CASH CHQ DR\nBDS CLEARING CIMB JKT TOMANG\nTOL" };
assert.deepEqual(mergeImportPasses([cimbCheque], [cimbBdsCheque], "cimb"), [cimbBdsCheque], "the optional CIMB clearing-system label cannot duplicate the real cheque row");
assert.equal(mergeImportPasses([cimbCheque, cimbCheque], [cimbBdsCheque, cimbBdsCheque], "cimb").length, 2, "repeated cheque occurrences are consumed one-to-one");
assert.equal(mergeImportPasses([cimbCheque], [{ ...cimbBdsCheque, name: "CASH CHQ DR BDS CLEARING OTHER PARTY" }], "cimb").length, 2, "different printed clearing parties remain separate");
assert.equal(mergeImportPasses([cimbCheque], [{ ...cimbBdsCheque, dateEvidence: "16/12", date: "2021-12-16" }], "cimb").length, 2, "separate cheque dates remain separate");
assert.equal(mergeImportPasses([cimbCheque], [cimbBdsCheque], "bca").length, 2, "the clearing-system normalization applies only to CIMB");
const cimbRows = (period, pdfPage = true) => parseImportAnswer({ response: JSON.stringify({
  statementPeriod: period,
  rows: [
    { dateEvidence: "01/12", name: "Miscellaneous charges", amount: "20,000.00", direction: "expense" },
    { dateEvidence: "14/12", amount: "1,768,959.00", direction: "income" },
  ],
}) }, "image", "2026-11", "", "cimb", pdfPage);
assert.deepEqual(cimbRows(cimbPeriod).map(row => [row.date, row.amount, row.direction]), [
  ["2021-12-01", 20000, "expense"], ["2021-12-14", 1768959, "income"],
]);
assert.deepEqual(cimbRows({ ...cimbPeriod, to: "2021-12-13" }).map(row => row.date), ["2021-12-01", ""]);
assert.equal(cimbRows(undefined)[0].date, "", "the selected month cannot replace CIMB's printed year");
assert.equal(cimbRows(cimbPeriod, false)[0].date, "", "the CIMB fallback applies only to scanned PDFs");
const cimbImageInput = { kind: "image", source: "auto", pdfPage: true, month: "2026-12", image: "data:image/jpeg;base64,AA==" };
for (const messages of [importMessages(cimbImageInput), importVerificationMessages({ ...cimbImageInput, bank: "cimb" }, cimbRows(cimbPeriod))]) {
  assert.ok(messages[0].content.includes("MISCELLANEOUS CHARGES or MONTHLY ADMIN FEE"), "both CIMB reads must retain the printed fee title");
  assert.ok(messages[0].content.includes("full printed business payer or recipient"), "both CIMB reads must preserve the full printed organization name");
}
assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-14", dateEvidence: "Posting date 14 Oct 2026", name: "Fabricated card purchase", amount: 28000, direction: "expense", activity: "purchase" }] }) })[0].date, "", "posting-only evidence cannot validate a text statement date");
const textRow = (dateEvidence, date = "2025-10-13") => parseImportAnswer({ response: JSON.stringify({ rows: [{ date, dateEvidence, name: "Fabricated text-PDF purchase", amount: 28000, direction: "expense", activity: "purchase" }] }) }, "text", "2026-10")[0];
assert.equal(textRow("13 Oct").date, "2026-10-13", "printed day and month use the selected review year");
assert.equal(textRow("13/10").date, "2026-10-13", "numeric day and month override a wrong model year");
assert.equal(textRow("13 Sep").date, "", "a different printed month waits for review");
assert.equal(textRow("Transaction date 13 Oct; Posting date 14 Oct 2026").date, "2026-10-13", "a yearless transaction date outranks a full posting date");
const evidencedTextRow = (dateEvidence, sourceText) => parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-13", dateEvidence, name: "Fabricated text-PDF purchase", amount: 28000, direction: "expense", activity: "purchase" }] }) }, "text", "2026-10", sourceText)[0];
assert.equal(evidencedTextRow("13 Oct", " 13  Oct   Fabricated text-PDF purchase 28.000").date, "2026-10-13", "a printed text date can be used despite whitespace differences");
assert.equal(evidencedTextRow("13 Oct", "14 Oct Fabricated text-PDF purchase 28.000").date, "", "a model date unsupported by the page waits for review");
assert.equal(evidencedTextRow("", "13 Oct Fabricated text-PDF purchase 28.000").date, "", "a date without printed evidence waits for review");
assert.equal(importMessages(validateImportInput({ kind: "image", month: "2026-10", image: "data:image/jpeg;base64,AA==" }))[0].content.includes("dateEvidence"), true);
assert.equal(importMessages(validateImportInput({ kind: "image", month: "2026-10", image: "data:image/jpeg;base64,AA==" }))[0].content.includes("THIS MONTH"), true, "image histories must use row dates instead of a generic month heading");
assert.equal(importMessages(validateImportInput({ kind: "image", month: "2026-10", image: "data:image/jpeg;base64,AA==" }))[0].content.includes("14 Apr 2025, 08:23"), true, "image histories may print small row dates with times under activity labels");
assert.equal(importMessages(input)[0].content.includes("Rp1.234.567 means 1234567"), true, "the prompt must spell out Indonesian thousand separators with fabricated examples");
assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-10", name: "QRIS WARUNG CONTOH", amount: 28000, direction: "expense", activity: "card_payment" }] }) })[0].activity, "purchase");
const bcaCredit = parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-13", dateEvidence: "13 Oct 2026", name: "1310/FTSCY/WS95271 9000.00 EXAMPLE NAME TRSF E-BANKING CR", amount: 9000, direction: "expense", activity: "purchase" }] }) })[0];
assert.equal(bcaCredit.direction, "income", "a printed BCA CR credit cannot enter a spending batch");
assert.equal(bcaCredit.activity, "income", "the credit needs review as possible own-account money");
assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ name: "EXAMPLE NAME", paymentMethod: "TRSF E-BANKING CR", amount: 9000, direction: "expense", activity: "purchase" }] }) })[0].activity, "income", "the code may appear in either extracted field");
assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ name: "TRSF E-BANKING DB EXAMPLE", amount: 9000, direction: "expense", activity: "purchase" }] }) })[0].activity, "purchase", "the CR safeguard does not rewrite debits");
assert.equal(importMessages(input)[0].content.includes("TRSF E-BANKING CR is an incoming credit"), true);
assert.equal(importMessages(input)[0].content.includes("PEND is not a date"), true);
assert.equal(importMessages(validateImportInput({ kind: "image", month: "2026-10", image: "data:image/jpeg;base64,AA==" }))[1].content[0].text.includes("dated rows below any PEND entry"), true);
const bcaPending = parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-13", dateEvidence: "13 Oct 2026", name: "PEND 1310/FTSCY/WS95271 TRSF E-BANKING CR", amount: 9000, direction: "income", activity: "income" }] }) })[0];
assert.equal(bcaPending.activity, "pending", "a printed PEND marker cannot become settled income");
assert.equal(bcaPending.date, "", "a pending row cannot inherit the following row's date");
for (const name of ["Move Money", "Pindah Dana antar Kantong", "Transfer Antar Kantong"]) {
  assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-10", name, amount: 28000, direction: "expense", activity: "purchase" }] }) })[0].activity, "transfer");
}
assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-10", name: "Bunga Tabungan", amount: "Rp 332", direction: "income", activity: "interest" }] }) })[0].activity, "interest");
assert.equal(importMessages(input)[0].content.includes("Completed can still contain expired payments"), true);
assert.equal(importMessages(input)[0].content.includes("a category total is not an individual payment"), true);
assert.equal(importMessages(input)[0].content.includes("use the transaction date for date and dateEvidence"), true);
assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-10", name: "Pembayaran kedaluwarsa", amount: "Rp 22.000", direction: "expense", activity: "purchase" }] }) })[0].activity, "failed");
assert.equal(importMessages(input)[0].content.includes("Use income for salary"), true);
assert.equal(parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-10", name: "Gaji dari Contoh Studio", amount: "Rp 3.500.000", direction: "income", activity: "income" }] }) })[0].activity, "income");
const deferred = parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-10", name: "Fabricated cafe", paymentMethod: "Example PayLater", amount: 39200, direction: "expense", activity: "purchase" }] }) })[0];
assert.equal(deferred.activity, "pay_later");
assert.equal(deferred.paymentMethod, "Example PayLater");
const amountFrom = (value) => parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-10", name: "Fabricated purchase", amount: value, direction: "expense", activity: "purchase" }] }) })[0].amount;
assert.equal(amountFrom("28.000"), 28000);
assert.equal(amountFrom("Rp 28.000,00"), 28000);
assert.equal(amountFrom("28,000.00"), 28000);
assert.equal(amountFrom("28000"), 28000);
assert.equal(amountFrom("28,000"), 0);
assert.equal(amountFrom("Rp100.000.00"), 100000, "OVO's dot before zero sen");
assert.equal(amountFrom("42.940.00"), 42940, "OCR's dot for comma");
assert.equal(amountFrom("500.00"), 500);
assert.equal(amountFrom("100.000.50"), 0, "non-zero sen still wait for review");
assert.equal(amountFrom("28.000,50"), 0);
assert.equal(amountFrom(true), 0);
assert.equal(amountFrom(28.5), 0);
assert.equal(neuronsUsed(response), 12);
assert.equal(neuronsUsed({}), RESERVATION);
assert.throws(() => parseImportAnswer({ choices: [{ finish_reason: "length", message: { content: "{}" } }] }));
assert.throws(() => parseImportAnswer({ response: "not json" }));
console.log("AI import: bounded inputs, source prompts, output validation and neuron accounting passed");

const cleanNameOf = (name, cleanName) => parseImportAnswer({ response: JSON.stringify({ rows: [{ date: "2026-10-10", name, cleanName, amount: 28000, direction: "expense", activity: "purchase" }] }) })[0].cleanName;
const publicBsiPurpose = "Penyediaan Tambahan Uang Persediaan Rupiah";
const publicBsiReceipt = `SPAN-250011305013410000001-${publicBsiPurpose}`;
const bsiPurposeRead = (cleanName, bank = "bsi", name = publicBsiReceipt) => parseImportAnswer({ response: JSON.stringify({ rows: [{ dateEvidence: "2025-06-12 10:22:00", name, cleanName, amount: 160000000, direction: "income" }] }) }, "image", "2025-06", "", bank, true)[0];
assert.equal(bsiPurposeRead(publicBsiReceipt).cleanName, publicBsiPurpose, "the real BSI voucher prefix must not truncate its printed purpose");
assert.equal(bsiPurposeRead(publicBsiReceipt).name, publicBsiReceipt, "the printed original remains available for review");
assert.equal(bsiPurposeRead("SPAN").cleanName, publicBsiPurpose, "a channel-only cleaned label must not replace its printed BSI purpose");
assert.equal(bsiPurposeRead("SPAN", "bni").cleanName, "SPAN", "the BSI channel correction does not change other banks");
assert.match(importMessages({kind:"image",image:"data:image/jpeg;base64,AA==",month:"2025-06",source:"bsi",pdfPage:true})[0].content, /preserve the full printed purpose/);
assert.equal(bsiPurposeRead("Uang Persediaan").cleanName, "Uang Persediaan", "a valid model-cleaned description is retained");
assert.equal(bsiPurposeRead(publicBsiReceipt, "bni").cleanName, publicBsiReceipt.slice(0, 60), "the BSI-specific prefix rule does not affect other banks");
assert.equal(bsiPurposeRead("", "bsi", "SPAN-transfer").cleanName, "SPAN-transfer", "an ambiguous prefix stays intact");
assert.equal(cleanNameOf("QRIS ALFAMART 0123 JKT", " Alfamart "), "Alfamart");
assert.equal(cleanNameOf("GRAB* A-5XK2 RIDE", "Grab"), "Grab");
assert.equal(cleanNameOf("Synthetic shop", undefined), "Synthetic shop", "missing cleanName falls back to the printed name");
assert.equal(cleanNameOf("Synthetic shop", "x".repeat(61)), "Synthetic shop", "an overlong cleanName falls back to the printed name");
assert.equal(cleanNameOf("Synthetic shop", "Shop 12345"), "Synthetic shop", "a cleanName with a code-like digit run falls back to the printed name");
assert.equal(cleanNameOf("Synthetic shop", "Shop 123"), "Shop 123", "short numbers such as a store brand survive");
assert.equal(cleanNameOf("A".repeat(100), ""), "A".repeat(60), "the fallback is cut to the cleanName limit");
const cleanFirst = [{ date: "2026-10-10", dateEvidence: "10/10/2026", name: "QRIS ALFAMART 0123 JKT", cleanName: "Alfamart", paymentMethod: "BCA", amount: 28000, direction: "expense", activity: "purchase" }];
const cleanSecond = [{ ...cleanFirst[0], cleanName: "Alfamart Jakarta" }, { ...cleanFirst[0], name: "Synthetic second row", cleanName: "Second", amount: 5000 }];
assert.deepEqual(mergeImportPasses(cleanFirst, cleanSecond), cleanSecond, "rows that differ only in cleanName still match exactly and keep the verified pass");
assert.deepEqual(mergeImportPasses([...cleanFirst, cleanFirst[0]], [cleanSecond[0], { ...cleanFirst[0], cleanName: "Other" }]).map((row) => row.cleanName), ["Alfamart Jakarta", "Other"], "duplicate rows pair one-to-one even when cleanName differs");
console.log("Import AI cleanName: validation fallbacks and cleanName-insensitive pass merging passed");


// Synthetic evidence: summaries never become transactions, including when a model invents total rows.
const summary = { from: "2026-10-01", to: "2026-10-31", incoming: 120000, outgoing: 100000, categories: { topup: 120000, sendMoney: 80000, merchant: 20000 } };
const summaryAnswer = (value, rows = []) => ({ response: JSON.stringify({ summary: value, rows }) });
assert.deepEqual(parseImportSummary(summaryAnswer(summary)), summary);
assert.deepEqual(parseImportAnswer(summaryAnswer(summary, [{ name: "Total expense", amount: 100000, direction: "expense", activity: "purchase" }])), []);
assert.equal(parseImportSummary({ response: JSON.stringify({ rows: [] }) }), undefined);
assert.throws(() => parseImportSummary(summaryAnswer({ ...summary, from: "2026-02-30" })));
assert.throws(() => parseImportSummary(summaryAnswer({ ...summary, incoming: -1 })));
assert.throws(() => parseImportSummary(summaryAnswer({ ...summary, categories: { sendMoney: 100001 } })));
assert.throws(() => parseImportSummary(summaryAnswer({ ...summary, categories: { sendMoney: 80000, merchant: 30000 } })));
assert.equal(parseImportSummary(summaryAnswer({ ...summary, closing: 20000 })).closing, undefined, "net movement cannot invent a closing balance");
assert.deepEqual(parseImportAnswer({ response: JSON.stringify({ rows: [{ name: "Connect to GOOGLE", amount: 0 }, { name: "Synthetic merchant", dateEvidence: "30 Oct 2026", amount: 20000, direction: "expense", activity: "purchase" }] }) }, "image").map(row => row.name), ["Synthetic merchant"]);
console.log("Import summaries: bounded period totals, zero generated rows, and nonmonetary DANA events passed");

const topupAnswer = (direction) => ({ response: JSON.stringify({ rows: [{ dateEvidence:"28 Oct 2026", name:"Top Up", amount:6000000, direction, activity:"purchase" }] }) });
assert.equal(parseImportAnswer(topupAnswer("income"),"image","2026-10")[0].activity,"topup");
assert.equal(parseImportAnswer(topupAnswer("expense"),"image","2026-10")[0].check,"direction");
