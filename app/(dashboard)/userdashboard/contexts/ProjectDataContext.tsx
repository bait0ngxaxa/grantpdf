"use client";

import React, {
    createContext,
    useContext,
    useState,
    type ReactNode,
} from "react";
import { useUserData } from "../hooks/useUserData";
import type { Project } from "@/type";
import type { LatestProject } from "@/type/models";
import type { UserProjectStats } from "../hooks/useUserData";
import type { ProjectToDelete } from "../hooks/useDashboardActions";
import { useDashboardUI } from "./DashboardUIContext";
import { USER_DASHBOARD_TAB } from "@/lib/shared/constants";

interface ProjectDataContextType {
    projects: Project[];
    totalProjects: number;
    totalDocuments: number;
    statusCounts: {
        pending: number;
        approved: number;
        rejected: number;
        editing: number;
        closed: number;
    };
    latestProject: LatestProject | null;
    isLoading: boolean;
    hasInitialDataLoaded: boolean;
    error: string | null;
    fetchUserData: () => Promise<void>;
    mutate: () => Promise<void>;
    fileToDelete: string | null;
    setFileToDelete: React.Dispatch<React.SetStateAction<string | null>>;
    projectToDelete: ProjectToDelete | null;
    setProjectToDelete: React.Dispatch<
        React.SetStateAction<ProjectToDelete | null>
    >;
    projectToEdit: Project | null;
    setProjectToEdit: React.Dispatch<React.SetStateAction<Project | null>>;
    editProjectName: string;
    setEditProjectName: (name: string) => void;
    editProjectDescription: string;
    setEditProjectDescription: (desc: string) => void;
    newProjectName: string;
    setNewProjectName: (name: string) => void;
    newProjectDescription: string;
    setNewProjectDescription: (desc: string) => void;
    selectedProgramId: number | null;
    setSelectedProgramId: (id: number | null) => void;
}

const ProjectDataContext = createContext<ProjectDataContextType | undefined>(
    undefined,
);

export function ProjectDataProvider({
    children,
    initialStats,
}: {
    children: ReactNode;
    initialStats?: UserProjectStats;
}) {
    const {
        activeTab,
        searchTerm,
        selectedStatus,
        selectedProgramFilterId,
        sortBy,
    } = useDashboardUI();
    const shouldLoadProjects = activeTab === USER_DASHBOARD_TAB.PROJECTS;

    const {
        projects,
        totalFiles,
        total,
        statusCounts,
        latestProject,
        isLoading,
        hasInitialDataLoaded,
        error,
        fetchUserData,
        mutate,
    } = useUserData(shouldLoadProjects, initialStats, {
        search: searchTerm,
        status: selectedStatus,
        programId: selectedProgramFilterId,
        sortBy,
    });

    const [fileToDelete, setFileToDelete] = useState<string | null>(null);
    const [projectToDelete, setProjectToDelete] =
        useState<ProjectToDelete | null>(null);
    const [projectToEdit, setProjectToEdit] = useState<Project | null>(null);
    const [editProjectName, setEditProjectName] = useState("");
    const [editProjectDescription, setEditProjectDescription] = useState("");
    const [newProjectName, setNewProjectName] = useState("");
    const [newProjectDescription, setNewProjectDescription] = useState("");
    const [selectedProgramId, setSelectedProgramId] = useState<number | null>(null);

    const value = {
        projects,
        totalProjects: total,
        totalDocuments: totalFiles,
        statusCounts,
        latestProject,
        isLoading,
        hasInitialDataLoaded,
        error,
        fetchUserData,
        mutate,
        fileToDelete,
        setFileToDelete,
        projectToDelete,
        setProjectToDelete,
        projectToEdit,
        setProjectToEdit,
        editProjectName,
        setEditProjectName,
        editProjectDescription,
        setEditProjectDescription,
        newProjectName,
        setNewProjectName,
        newProjectDescription,
        setNewProjectDescription,
        selectedProgramId,
        setSelectedProgramId,
    };

    return (
        <ProjectDataContext.Provider value={value}>
            {children}
        </ProjectDataContext.Provider>
    );
}

export function useProjectDataData() {
    const context = useContext(ProjectDataContext);
    if (context === undefined) {
        throw new Error(
            "useProjectDataData must be used within a ProjectDataProvider",
        );
    }
    return context;
}
