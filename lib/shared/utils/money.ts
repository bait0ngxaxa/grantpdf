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
