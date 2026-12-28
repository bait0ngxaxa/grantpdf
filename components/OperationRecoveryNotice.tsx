import React from "react";
import Link from "next/link";
import { ExternalLink, Loader2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { UnresolvedPhase } from "@/lib/client/upload/operationOutcome";
import type { UnresolvedOperation } from "@/lib/client/upload/useLogicalOperation";

export interface OperationRecovery {
    unresolved: UnresolvedOperation | null;
    isSubmitting: boolean;
    onRetry: () => void;
    onStartNew: () => void;
}

interface OperationRecoveryNoticeProps extends OperationRecovery {
    /** Where the user can see whether the earlier request was stored. */
    check: { label: string; href?: string; onClick?: () => void };
}

const MESSAGES: Readonly<
    Record<UnresolvedPhase, { title: string; description: string }>
> = {
    unknown: {
        title: "ยังไม่สามารถยืนยันผลการบันทึกได้",
        description:
            "กรุณาตรวจสอบรายการที่บันทึกไว้ หรือลองตรวจสอบคำขอเดิมอีกครั้ง การตรวจสอบคำขอเดิมจะไม่สร้างรายการซ้ำ",
    },
    processing: {
        title: "คำขอเดิมกำลังดำเนินการอยู่",
        description:
            "กรุณารอสักครู่แล้วตรวจสอบคำขอเดิมอีกครั้ง หากการเชื่อมต่อขาดหาย อาจต้องรอประมาณ 5 นาที",
    },
    recovery_required: {
        title: "คำขอเดิมอาจสร้างผลลัพธ์แล้วและต้องได้รับการตรวจสอบ",
        description:
            "กรุณาตรวจสอบรายการที่บันทึกไว้ หากไม่พบรายการ ให้ติดต่อผู้ดูแลระบบก่อนเริ่มคำขอใหม่",
    },
    payload_conflict: {
        title: "คำขอเดิมที่ยังไม่ทราบผลใช้ข้อมูลต่างจากที่แก้ไขล่าสุด",
        description:
            "ระบบยังไม่ได้ส่งข้อมูลที่แก้ไข กรุณาตรวจสอบคำขอเดิมก่อน หรือเริ่มคำขอใหม่ด้วยข้อมูลที่แก้ไขแล้ว",
    },
    unverified: {
        title: "มีคำขอก่อนหน้าที่ยังไม่ได้ยืนยันผล",
        description:
            "หน้านี้ถูกปิดหรือโหลดใหม่ก่อนทราบผล กรุณาตรวจสอบรายการที่บันทึกไว้ก่อนเริ่มคำขอใหม่",
    },
};

/** Explains an unresolved request and offers every safe way forward. */
export function OperationRecoveryNotice({
    unresolved,
    isSubmitting,
    onRetry,
    onStartNew,
    check,
}: OperationRecoveryNoticeProps): React.JSX.Element | null {
    if (!unresolved) return null;
    const { title, description } = MESSAGES[unresolved.phase];

    return (
        <div
            role="alert"
            className="mt-6 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-left text-sm leading-6 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-100"
        >
            <p className="font-semibold">{title}</p>
            <p className="mt-1">{description}</p>
            {unresolved.detail && (
                <p className="mt-1 [overflow-wrap:anywhere]">
                    การตรวจสอบครั้งล่าสุด: {unresolved.detail}
                </p>
            )}
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                {unresolved.phase !== "unverified" && (
                    <Button
                        type="button"
                        onClick={onRetry}
                        disabled={isSubmitting}
                        className="h-11 rounded-xl px-4"
                    >
                        {isSubmitting ? (
                            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
                        ) : (
                            <RotateCcw className="h-4 w-4" />
                        )}
                        ตรวจสอบคำขอเดิมอีกครั้ง
                    </Button>
                )}
                {check.href ? (
                    <Button
                        asChild
                        variant="outline"
                        className="h-11 rounded-xl px-4"
                    >
                        {/* A new tab keeps the form and the original request. */}
                        <Link href={check.href} target="_blank" rel="noopener">
                            <ExternalLink className="h-4 w-4" />
                            {check.label}
                        </Link>
                    </Button>
                ) : (
                    <Button
                        type="button"
                        variant="outline"
                        onClick={check.onClick}
                        className="h-11 rounded-xl px-4"
                    >
                        {check.label}
                    </Button>
                )}
                <Button
                    type="button"
                    variant="outline"
                    onClick={onStartNew}
                    disabled={isSubmitting}
                    className="h-11 rounded-xl px-4"
                >
                    ตรวจสอบแล้ว เริ่มคำขอใหม่
                </Button>
            </div>
            <p className="mt-2 text-xs leading-5">
                หากคำขอเดิมบันทึกสำเร็จแล้ว
                การเริ่มคำขอใหม่จะสร้างรายการเพิ่มอีกหนึ่งรายการ
            </p>
        </div>
    );
}
