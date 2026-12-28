import { describe, expect, it } from "vitest";
import { validateSummary } from "@/lib/validation/documentValidators/validateSummary";
import { summarySchema, type SummaryData } from "@/lib/validation/schemas";
import { initialSummaryData } from "@/config/initialData";
import {
    formatSatangAsBahtText,
    satangToBahtNumber,
} from "@/lib/shared/utils/money";

function summary(sec1: string, sec2: string, sec3: string, sum: string): SummaryData {
    const text = Object.fromEntries(
        Object.keys(initialSummaryData).map((key) => [key, "ข้อมูล"]),
    );
    return { ...initialSummaryData, ...text, sec1, sec2, sec3, sum };
}
const LARGEST = "9,999,999,999,999.99";

describe("summary amounts", () => {
    it.each([
        [["100000", "150000", "50000", "300000"], ["100,000", "150,000", "50,000", "300,000"]],
        [["0", "100", "0", "100"], ["0", "100", "0", "100"]],
        [["0.10", "0.20", "0", "0.30"], ["0.10", "0.20", "0", "0.30"]],
        [["10.01", "20.02", "30.03", "60.06"], ["10.01", "20.02", "30.03", "60.06"]],
        [["1,000", "1,234,567.5", "0", "1235567.50"], ["1,000", "1,234,567.50", "0", "1,235,567.50"]],
        [[" 1 ", "\t2", "3\n", " 6 "], ["1", "2", "3", "6"]],
        [["0100", "0", "0", "100.00"], ["100", "0", "0", "100"]],
        [[LARGEST, "0", "0", LARGEST], [LARGEST, "0", "0", LARGEST]],
    ])("accepts %j exactly", ([sec1, sec2, sec3, sum], expected) => {
        const data = summarySchema.parse(summary(sec1, sec2, sec3, sum));
        expect([data.sec1, data.sec2, data.sec3, data.sum]).toEqual(expected);
    });

    it.each([
        ["100000", "150000", "50000", "350000"],
        ["0.10", "0.20", "0", "0.31"],
        ["0.10", "0.20", "0", "0.29"],
        [LARGEST, "0.01", "0", LARGEST],
    ])("rejects %s + %s + %s = %s on the total field", (sec1, sec2, sec3, sum) => {
        const result = validateSummary(summary(sec1, sec2, sec3, sum));
        expect(result.isValid).toBe(false);
        expect(Object.keys(result.errors)).toEqual(["sum"]);
        expect(result.errors.sum).toContain("ยอดรวมต้องเท่ากับผลรวม");
    });

    it.each([
        "-1", "+1", "", " ", "abc", "๑๐๐", "1,00", "1,0000", ",100", "0,100", "1 000", "1.2.3", "1.", ".5",
        "1.001", "1e3", "NaN", "Infinity", "0x10", "0b1", "10000000000000", "9".repeat(5000),
    ])("rejects %j in every amount field", (value) => {
        for (const index of [0, 1, 2, 3]) {
            const values = ["0", "0", "0", "0"];
            values[index] = value;
            const [sec1, sec2, sec3, sum] = values;
            const { errors } = validateSummary(summary(sec1, sec2, sec3, sum));
            expect(Object.keys(errors)).toEqual([["sec1", "sec2", "sec3", "sum"][index]]);
        }
    });
});

describe("amounts written to Excel", () => {
    // Expected words were read from BAHTTEXT in Microsoft Excel 16.
    it.each([
        ["0", 0, "ศูนย์บาทถ้วน"],
        ["1", 0.01, "หนึ่งสตางค์"],
        ["21", 0.21, "ยี่สิบเอ็ดสตางค์"],
        ["30000000", 300000, "สามแสนบาทถ้วน"],
        ["841200142614811", 8412001426148.11, "แปดล้านสี่แสนหนึ่งหมื่นสองพันเอ็ดล้านสี่แสนสองหมื่นหกพันหนึ่งร้อยสี่สิบแปดบาทสิบเอ็ดสตางค์"],
        ["999999999999999", 9999999999999.99, "เก้าล้านเก้าแสนเก้าหมื่นเก้าพันเก้าร้อยเก้าสิบเก้าล้านเก้าแสนเก้าหมื่นเก้าพันเก้าร้อยเก้าสิบเก้าบาทเก้าสิบเก้าสตางค์"],
    ])("converts %s satang", (satang, number, text) => {
        expect(satangToBahtNumber(BigInt(satang))).toBe(number);
        expect(formatSatangAsBahtText(BigInt(satang))).toBe(text);
    });
});
