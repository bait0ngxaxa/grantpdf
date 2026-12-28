import { type ReactNode, type FormEvent } from "react";
import {
    PageLayout,
    PreviewModal,
    ErrorAlert,
} from "@/app/(document)/components";
import { DocumentActionBar } from "./DocumentActionBar";
import { DocumentFormHeader } from "./DocumentFormHeader";
import {
    OperationRecoveryNotice,
    type OperationRecovery,
} from "@/components/OperationRecoveryNotice";
import { ROUTES } from "@/lib/shared/constants";
import { CreateDocSuccessModal } from "@/components/ui";

interface DocumentEditorLayoutProps {
    // Page Config
    title: string;
    subtitle?: string;
    headerContent?: ReactNode;

    // Form Logic
    onSubmit: (e: FormEvent<HTMLFormElement>) => void;
    isSubmitting: boolean;
    isDirty: boolean;
    onConfirmExit: () => void;
    onPreview: () => void;

    // Feedback
    message: string | null;
    isError: boolean;
    recovery: OperationRecovery;

    // Preview Modal
    isPreviewOpen: boolean;
    onClosePreview: () => void;
    onConfirmPreview: () => void;
    previewContent: ReactNode;
    previewErrorMessage?: string;

    // Success Modal
    isSuccessOpen: boolean;
    onCloseSuccess: () => void;
    fileName?: string;
    downloadUrl: string | null;
    successDocumentType?: string;
    onSuccessRedirect: () => void;

    // Content
    children: ReactNode;
    actions?: ReactNode;
}

export function DocumentEditorLayout({
    title,
    subtitle,
    headerContent,
    onSubmit,
    isSubmitting,
    isDirty,
    onConfirmExit,
    onPreview,
    message,
    isError,
    recovery,
    isPreviewOpen,
    onClosePreview,
    onConfirmPreview,
    previewContent,
    previewErrorMessage,
    isSuccessOpen,
    onCloseSuccess,
    fileName,
    downloadUrl,
    successDocumentType = "เอกสาร",
    onSuccessRedirect,
    children,
    actions,
}: DocumentEditorLayoutProps): React.JSX.Element {
    return (
        <PageLayout
            title={title}
            subtitle={subtitle}
            headerContent={
                headerContent || (
                    <DocumentFormHeader title={title} subtitle={subtitle} />
                )
            }
            isDirty={isDirty}
            onConfirmExit={onConfirmExit}
        >
            <form onSubmit={onSubmit} className="space-y-8">
                {children}

                {actions || (
                    <DocumentActionBar
                        onPreview={onPreview}
                        isSubmitting={isSubmitting}
                    />
                )}
            </form>

            <ErrorAlert message={message} isError={isError} />
            <OperationRecoveryNotice
                {...recovery}
                check={{
                    label: "เปิดรายการเอกสารในแท็บใหม่",
                    href: ROUTES.DASHBOARD,
                }}
            />

            {/* Preview Modal */}
            <PreviewModal
                isOpen={isPreviewOpen}
                onClose={onClosePreview}
                onConfirm={onConfirmPreview}
                errorMessage={previewErrorMessage}
            >
                {previewContent}
            </PreviewModal>

            {/* Success Modal */}
            <CreateDocSuccessModal
                isOpen={isSuccessOpen}
                onClose={onCloseSuccess}
                fileName={fileName || "เอกสาร"}
                downloadUrl={downloadUrl}
                documentType={successDocumentType || "เอกสาร"}
                onRedirect={onSuccessRedirect}
            />
        </PageLayout>
    );
}
