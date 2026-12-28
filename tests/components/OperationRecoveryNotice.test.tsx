import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { OperationRecoveryNotice } from "@/components/OperationRecoveryNotice";
import type { UnresolvedPhase } from "@/lib/client/upload";

const RETRY = "ตรวจสอบคำขอเดิมอีกครั้ง";
const CHECK = "เปิดรายการเอกสาร";
const START = "ตรวจสอบแล้ว เริ่มคำขอใหม่";

it.each([
    ["unknown", [RETRY, CHECK, START]],
    ["unverified", [CHECK, START]],
    ["preparation_unverified", [CHECK, START]],
    // Neither the list nor a new request of the other account would help.
    ["account_mismatch", [RETRY]],
] as [UnresolvedPhase, string[]][])("offers only useful actions for %s", (phase, labels) => {
    render(
        <OperationRecoveryNotice
            unresolved={{ phase, detail: null }} isSubmitting={false}
            onRetry={vi.fn()} onStartNew={vi.fn()} check={{ label: CHECK, onClick: vi.fn() }}
        />,
    );
    expect(screen.getAllByRole("button").map((button) => button.textContent?.trim())).toEqual(labels);
});
