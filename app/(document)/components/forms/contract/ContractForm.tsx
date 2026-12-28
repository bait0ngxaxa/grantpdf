"use client";

import { type FormEvent } from "react";
import { useSearchParams } from "next/navigation";

import { PreviewField } from "@/app/(document)/components/PreviewField";
import { PreviewGrid } from "@/app/(document)/components/PreviewField";
import { DocumentEditorLayout } from "@/app/(document)/components/DocumentEditorLayout";
import { useDocumentForm } from "@/app/(document)/hooks/useDocumentForm";
import { usePreviewModal } from "@/app/(document)/hooks/usePreviewModal";
import { useDocumentValidation } from "@/app/(document)/hooks/useDocumentValidation";
import { useExitConfirmation } from "@/app/(document)/hooks/useExitConfirmation";
import { type ContractData, initialContractData } from "@/config/initialData";
import { type DocumentValidationResult } from "@/lib/validation";
import { BudgetSection } from "./BudgetSection";
import { ContractorInfoSection } from "./ContractorInfoSection";
import { ProjectDetailsSection } from "./ProjectDetailsSection";

async function validateContractForm(
    data: ContractData,
): Promise<DocumentValidationResult<ContractData>> {
    return (
        await import("@/lib/validation/documentValidators/validateContract")
    ).validateContract(data);
}

export function ContractForm(): React.JSX.Element {
    const searchParams = useSearchParams();
    const contractCode = searchParams.get("contractCode") || "";
    const projectId = searchParams.get("projectId") || "";

    const { isPreviewOpen, openPreview, closePreview, confirmPreview } =
        usePreviewModal();

    const {
        formData,
        setFormData,
        handleChange,
        handleSubmit,
        isSubmitting,
        message,
        isError,
        isSuccessModalOpen,
        setIsSuccessModalOpen,
        generatedFileUrl,
        recovery,
        isDirty,
    } = useDocumentForm<ContractData>({
        initialData: initialContractData,
        apiEndpoint: "/api/generate/contract",
        documentType: "Word",
        projectId,
        prepareFormData: (_data, formDataObj) => {
            // Override contractnumber with contractCode if available
            if (contractCode) {
                formDataObj.set("contractnumber", contractCode);
            }
        },
    });

    // Use validation hook
    const {
        errors,
        getHandlePreview: handlePreview,
        createCitizenIdChangeHandler,
        validateBeforeSubmit,
    } = useDocumentValidation<ContractData>({
        validateForm: validateContractForm,
        openPreview,
        formData,
    });

    // Create citizen ID change handler
    const handleCitizenIdChange = createCitizenIdChangeHandler(
        "citizenid",
        setFormData,
    );

    // Wrap validateBeforeSubmit
    const onSubmit = (e: FormEvent<HTMLFormElement>): void => {
        validateBeforeSubmit(e, formData, handleSubmit);
    };

    const { handleConfirmExit, allowNavigation } = useExitConfirmation({
        isDirty,
    });

    return (
        <DocumentEditorLayout
            title="สร้างหนังสือสัญญาเพื่อรับรองการลงนาม"
            subtitle={
                contractCode
                    ? `ประเภท: ${contractCode}`
                    : "กรุณากรอกข้อมูลให้ครบถ้วนเพื่อสร้างเอกสารสัญญา"
            }
            onSubmit={onSubmit}
            isSubmitting={isSubmitting}
            isDirty={isDirty}
            onConfirmExit={handleConfirmExit}
            onPreview={handlePreview}
            message={message}
            isError={isError}
            recovery={recovery}
            isPreviewOpen={isPreviewOpen}
            onClosePreview={closePreview}
            onConfirmPreview={confirmPreview}
            previewContent={
                <>
                    <PreviewGrid>
                        <PreviewField
                            label="ชื่อไฟล์"
                            value={formData.fileName}
                        />
                        <PreviewField
                            label="ชื่อโครงการ"
                            value={formData.projectName}
                        />
                    </PreviewGrid>

                    {contractCode && (
                        <PreviewField label="รหัสสัญญา" value={contractCode} />
                    )}

                    <PreviewField
                        label="เลขที่สัญญา"
                        value={formData.contractnumber}
                    />

                    <PreviewGrid>
                        <PreviewField label="วันที่" value={formData.date} />
                        <PreviewField
                            label="ระหว่าง"
                            value={formData.projectOffer}
                        />
                    </PreviewGrid>

                    <PreviewGrid>
                        <PreviewField label="โดย" value={formData.owner} />
                        <PreviewField
                            label="รับดำเนินโครงการจาก"
                            value={formData.projectCo}
                        />
                    </PreviewGrid>

                    <PreviewGrid>
                        <PreviewField
                            label="รหัสโครงการ"
                            value={formData.projectCode}
                        />
                        <PreviewField
                            label="ตามข้อตกลงเลขที่"
                            value={formData.acceptNum}
                        />
                    </PreviewGrid>

                    <PreviewGrid>
                        <PreviewField
                            label="ชื่อผู้รับจ้าง"
                            value={formData.name}
                        />
                        <PreviewField
                            label="ที่อยู่"
                            value={formData.address}
                        />
                    </PreviewGrid>

                    <PreviewGrid>
                        <PreviewField
                            label="เลขบัตรประชาชน"
                            value={formData.citizenid}
                        />
                        <PreviewField
                            label="วันหมดอายุ"
                            value={formData.citizenexpire}
                        />
                    </PreviewGrid>

                    <PreviewField label="ชื่อพยาน" value={formData.witness} />

                    <PreviewGrid>
                        <PreviewField label="งบประมาณ" value={formData.cost} />
                        <PreviewField
                            label="ระยะเวลา (เดือน)"
                            value={formData.timelineMonth}
                        />
                    </PreviewGrid>

                    <PreviewGrid>
                        <PreviewField
                            label="เริ่มตั้งแต่"
                            value={formData.timelineText}
                        />
                        <PreviewField
                            label="จำนวนงวด"
                            value={formData.section}
                        />
                    </PreviewGrid>
                </>
            }
            isSuccessOpen={isSuccessModalOpen}
            onCloseSuccess={() => setIsSuccessModalOpen(false)}
            fileName={formData.fileName}
            downloadUrl={generatedFileUrl}
            successDocumentType="เอกสาร Word"
            onSuccessRedirect={allowNavigation}
        >
            <ProjectDetailsSection
                formData={formData}
                handleChange={handleChange}
                errors={errors}
                contractCode={contractCode}
            />

            <ContractorInfoSection
                formData={formData}
                handleChange={handleChange}
                handleCitizenIdChange={handleCitizenIdChange}
                errors={errors}
            />

            <BudgetSection
                formData={formData}
                handleChange={handleChange}
                errors={errors}
            />
        </DocumentEditorLayout>
    );
}
