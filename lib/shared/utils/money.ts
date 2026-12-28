// Excel keeps 15 significant digits: 13 baht digits plus 2 satang digits.
const MAX_SATANG = BigInt("999999999999999");
const SATANG_PER_BAHT = BigInt(100);
const BAHT_PATTERN = /^(\d+|[1-9]\d{0,2}(?:,\d{3})+)(?:\.(\d{1,2}))?$/;

export const MAX_BAHT_TEXT = "9,999,999,999,999.99";

/** Parses a non-negative baht amount exactly. Returns null instead of rounding or guessing. */
export function parseBahtToSatang(value: string): bigint | null {
    const trimmed = value.trim();
    if (trimmed.length > MAX_BAHT_TEXT.length) return null;

    const match = BAHT_PATTERN.exec(trimmed);
    if (!match) return null;

    const baht = match[1].replace(/,/g, "");
    const satang = (match[2] ?? "").padEnd(2, "0");
    const total = BigInt(`${baht}${satang}`);
    return total <= MAX_SATANG ? total : null;
}

/** Whole baht keeps the template's existing display. Satang always shows two digits. */
export function formatSatangAsBaht(value: bigint): string {
    const baht = (value / SATANG_PER_BAHT)
        .toString()
        .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const satang = (value % SATANG_PER_BAHT).toString().padStart(2, "0");
    return satang === "00" ? baht : `${baht}.${satang}`;
}

/** Exact within the supported range: Excel stores the same 15 significant digits. */
export function satangToBahtNumber(value: bigint): number {
    return Number(value) / 100;
}

const THAI_DIGITS = ["", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า"];
const THAI_PLACES = ["", "สิบ", "ร้อย", "พัน", "หมื่น", "แสน"];

function readThaiInteger(digits: string): string {
    if (digits.length > 6) {
        return `${readThaiInteger(digits.slice(0, -6))}ล้าน${readThaiGroup(digits.slice(-6), true)}`;
    }
    return readThaiGroup(digits, false);
}

function readThaiGroup(digits: string, followsMillions: boolean): string {
    return [...digits]
        .map((character, index) => {
            const digit = Number(character);
            const place = digits.length - 1 - index;
            if (digit === 0) return "";
            if (place === 1 && digit === 1) return "สิบ";
            if (place === 1 && digit === 2) return "ยี่สิบ";
            const hasHigherDigit =
                followsMillions || /[1-9]/.test(digits.slice(0, index));
            if (place === 0 && digit === 1 && hasHigherDigit) return "เอ็ด";
            return `${THAI_DIGITS[digit]}${THAI_PLACES[place]}`;
        })
        .join("");
}

/** Matches Excel's BAHTTEXT so previews that do not calculate show the same words. */
export function formatSatangAsBahtText(value: bigint): string {
    const baht = value / SATANG_PER_BAHT;
    const satang = value % SATANG_PER_BAHT;
    if (value === BigInt(0)) return "ศูนย์บาทถ้วน";

    const bahtText =
        baht === BigInt(0) ? "" : `${readThaiInteger(baht.toString())}บาท`;
    return satang === BigInt(0)
        ? `${bahtText}ถ้วน`
        : `${bahtText}${readThaiInteger(satang.toString())}สตางค์`;
}
