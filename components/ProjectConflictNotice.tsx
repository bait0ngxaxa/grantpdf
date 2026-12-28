import React from "react";
import { Loader2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui";
import { PROJECT_VERSION_CONFLICT_MESSAGE } from "@/lib/shared/constants";

export interface ProjectConflictValue {
    label: string;
    value: string;
}

interface ProjectConflictNoticeProps {
    /** Null until the latest project is loaded. */
    latestValues: ProjectConflictValue[] | null;
    isReloading: boolean;
    onReload: () => void;
}

/** Explains a stale save and shows the stored values next to the kept input. */
export function ProjectConflictNotice({
    latestValues,
    isReloading,
    onReload,
}: ProjectConflictNoticeProps): React.JSX.Element {
    return (
        <div
            role="alert"
            className="mb-4 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-100"
        >
            {latestValues === null ? (
                <>
                    <p className="font-semibold">
                        {PROJECT_VERSION_CONFLICT_MESSAGE}
                    </p>
                    <p className="mt-1">ข้อมูลที่คุณแก้ไว้ยังอยู่ในฟอร์มนี้</p>
                    <Button
                        type="button"
                        variant="outline"
                        onClick={onReload}
                        disabled={isReloading}
                        className="mt-3 h-11 rounded-xl px-4"
                    >
                        {isReloading ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin motion-reduce:animate-none" />
                        ) : (
                            <RotateCcw className="mr-2 h-4 w-4" />
                        )}
                        โหลดข้อมูลล่าสุด
                    </Button>
                </>
            ) : (
                <>
                    <p className="font-semibold">
                        โหลดข้อมูลล่าสุดแล้ว
                        ตรวจสอบค่าที่คุณแก้ไว้เทียบกับค่าล่าสุดในระบบก่อนบันทึก
                    </p>
                    <dl className="mt-2 grid gap-x-3 gap-y-1 sm:grid-cols-[auto_minmax(0,1fr)]">
                        {latestValues.map(({ label, value }) => (
                            <React.Fragment key={label}>
                                <dt className="font-semibold">{label}</dt>
                                <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                                    {value || "ไม่มี"}
                                </dd>
                            </React.Fragment>
                        ))}
                    </dl>
                </>
            )}
        </div>
    );
}
